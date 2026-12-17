const express = require("express");
const {
  readData,
  applyChanges,
  updateMeta,
  uid,
  isSupabaseConfigured,
  getCompanyWeeklyReport,
  upsertCompanyWeeklyReport,
  backfillCompanyWeeklyReportSource,
  listAttendance,
  getAttendanceSession,
  createAttendanceSession,
  updateAttendanceSession,
  deleteAttendanceSession,
  upsertAttendanceRecords
} = require("./store");
const {
  todayKstIso,
  isIsoDate,
  parseCheckinCode,
  normalizeAttendanceStatus,
  normalizeSessionStatus,
  targetParticipantsForCompany,
  resolveActorParticipant,
  buildCompanyAttendance,
  buildAttendanceSummary,
  buildAttendanceCsv
} = require("./attendance");
const {
  getConsultingWeek,
  assembleCompanyWeeklyReport,
  mergeAssembledDraft,
  reportSourceIsCurrent,
  normalizeReportDoc,
  companyWeeklyReportId
} = require("./weekly-report");
const { draftNarratives } = require("./report-draft");
const { matchesCompanyPmo } = require("./pmo");
const { signSession, actorFromRequest } = require("./session");
const { assertCanApply, assertActorActive, assertCompanyRead, scopeDashboard } = require("./access");
const { normalizeChanges } = require("./store-changes");

async function applyNarrativeDraft(report, company, { onlyBlank = false } = {}) {
  if (!report?.body) return report;
  const draft = await draftNarratives(company?.name, report.body.taskRows || []);
  const weekBlank = !String(report.body.weekSummary || "").trim();
  const planBlank = !String(report.body.nextWeekPlan || "").trim();
  if (!onlyBlank || weekBlank) report.body.weekSummary = draft.weekSummary;
  if (!onlyBlank || planBlank) report.body.nextWeekPlan = draft.nextWeekPlan;
  if (!onlyBlank || weekBlank || planBlank) report.body.narrativeSource = draft.source;
  return report;
}

async function refreshOpenDraft(report, company, weekNumber) {
  const assembled = assembleCompanyWeeklyReport(company, weekNumber);
  const merged = mergeAssembledDraft(report, assembled);
  report.body = merged.body;
  report.source = merged.source;
  const weekBlank = !String(report.body.weekSummary || "").trim();
  const planBlank = !String(report.body.nextWeekPlan || "").trim();
  if (!weekBlank && !planBlank) return report;
  const draft = await draftNarratives(company?.name, report.body.taskRows || []);
  if (weekBlank) report.body.weekSummary = draft.weekSummary;
  if (planBlank) report.body.nextWeekPlan = draft.nextWeekPlan;
  if (report.body.narrativeSource !== "edited") report.body.narrativeSource = draft.source;
  return report;
}

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin2026";

function nameKey(value) {
  return String(value || "").replace(/\s+/g, "").toLowerCase();
}

function withToken(actor) {
  return { ...actor, token: signSession(actor) };
}

function requireActor(req, res) {
  const actor = actorFromRequest(req);
  if (!actor) {
    res.status(401).json({ error: "로그인이 필요합니다. 다시 로그인해 주세요." });
    return null;
  }
  return actor;
}

function requireAdmin(req, res) {
  const actor = requireActor(req, res);
  if (!actor) return null;
  if (actor.role !== "admin") {
    res.status(403).json({ error: "관리자만 실행할 수 있습니다." });
    return null;
  }
  return actor;
}

function findPmoParticipant(company, email) {
  const key=String(email || '').trim().toLowerCase();
  return company.participants.find(p => String(p.email || '').trim().toLowerCase() === key) || null;
}

function createRouter() {
  const router = express.Router();
  // Authenticate once and revalidate membership for every protected request.
  router.use(async (req,res,next) => {
    const publicRoute = (req.method === 'GET' && ['/health','/companies'].includes(req.path)) || (req.method === 'POST' && ['/auth/admin','/auth/participant','/auth/register'].includes(req.path));
    if (publicRoute) return next();
    try {
      const actor=requireActor(req,res); if (!actor) return;
      const data=await readData(); assertActorActive(actor,data);
      const companyReport=req.path.match(/^\/companies\/([^/]+)\/weekly-reports\//);
      if (companyReport) assertCompanyRead(actor,decodeURIComponent(companyReport[1]),data,{report:true});
      const companyAttendance=req.path.match(/^\/companies\/([^/]+)\/attendance(?:\/|$)/);
      if (companyAttendance) assertCompanyRead(actor,decodeURIComponent(companyAttendance[1]),data);
      req.actor=actor; req.dashboard=data; next();
    } catch(err) { next(err); }
  });
  router.get('/companies', async (_req,res,next) => {
    try { const data=await readData(); res.json({companies:data.companies.map(c => ({id:c.id,name:c.name}))}); } catch(err) {next(err);}
  });
  router.get('/auth/session', async (req,res,next) => {
    try {
      const actor={...req.actor};
      if (actor.role === 'pmo') {
        const company=req.dashboard.companies.find(c => c.id === actor.companyId);
        actor.participantId=findPmoParticipant(company,actor.email)?.id || null;
      }
      res.json(withToken(actor));
    } catch(err) {next(err);}
  });

  router.get("/health", (_req, res) => {
    const db = isSupabaseConfigured() ? "supabase" : "json-file";
    res.json({
      ok: true,
      service: "ax-pjt-dashboard",
      db,
      runtime: process.env.VERCEL ? "vercel" : "node",
      supabaseConfigured: isSupabaseConfigured(),
      time: new Date().toISOString(),
      ...(process.env.VERCEL && !isSupabaseConfigured()
        ? {
            warning:
              "Vercel Environment Variables에 SUPABASE_URL, SUPABASE_SECRET_KEY를 설정하세요."
          }
        : {})
    });
  });

  router.get("/dashboard", async (req, res, next) => {
    try {
      res.json(scopeDashboard(req.actor, await readData()));
    } catch (err) {
      next(err);
    }
  });

  // 전체 스냅샷 덮어쓰기는 동시 사용 시 다른 사용자의 데이터를 지우므로 받지 않는다(구버전 화면 대비).
  router.put("/dashboard", (_req, res) => {
    res.status(409).json({
      error: "화면이 최신 버전이 아닙니다. 새로고침(F5) 후 다시 저장해 주세요.",
      reload: true
    });
  });

  router.patch("/dashboard", async (req, res, next) => {
    try {
      const actor = requireActor(req, res);
      if (!actor) return;
      const changes = req.body?.changes;
      if (!changes || typeof changes !== "object") {
        return res.status(400).json({ error: "changes 객체가 필요합니다." });
      }
      const current = await readData();
      const normalized = normalizeChanges(changes);
      assertActorActive(actor, current);
      assertCanApply(actor, normalized, current);
      await applyChanges(normalized, actor);
      await updateMeta({ lastSavedAt: new Date().toISOString() });
      const latest=await readData();
      if (actor.role === 'participant' && normalized.participants.updated.some(p => p.id === actor.participantId)) {
        const profile=latest.companies.find(c => c.id === actor.companyId)?.participants.find(p => p.id === actor.participantId);
        const refreshed={...actor,name:profile.name,email:profile.email};
        return res.json({...scopeDashboard(refreshed,latest),session:withToken(refreshed)});
      }
      res.json(scopeDashboard(actor,latest));
    } catch (err) { next(err); }
  });

  router.post("/auth/admin", (req, res) => {
    const password = String(req.body?.password || "");
    if (password !== ADMIN_PASSWORD) {
      return res.status(401).json({ error: "비밀번호가 올바르지 않습니다." });
    }
    res.json(withToken({ role: "admin", name: "관리자" }));
  });

  router.post("/auth/participant", async (req, res, next) => {
    try {
      const companyId = String(req.body?.companyId || "");
      const name = String(req.body?.name || "").trim();
      const email = String(req.body?.email || "").trim().toLowerCase();

      if (!companyId || !name || !email) {
        return res.status(400).json({ error: "협력사, 이름, 이메일을 모두 입력해 주세요." });
      }

      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) {
        return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });
      }

      const byEmail = company.participants.find((p) => String(p.email || "").trim().toLowerCase() === email);
      const participant = byEmail && nameKey(byEmail.name) === nameKey(name) ? byEmail : null;

      if (matchesCompanyPmo(company, name, email)) {
        const linked = findPmoParticipant(company, email);
        return res.json(
          withToken({
            role: "pmo",
            name,
            email,
            companyId: company.id,
            participantId: linked?.id || null
          })
        );
      }

      if (byEmail && !participant) {
        return res.status(401).json({
          error: "이미 등록된 이메일입니다. 등록할 때 입력한 이름과 같은지 확인해 주세요."
        });
      }

      if (!participant) {
        return res.status(404).json({
          error: "등록된 정보가 없습니다. 부서를 입력해 신규 등록할 수 있습니다.",
          needRegister: true
        });
      }

      res.json(
        withToken({
          role: "participant",
          name: participant.name,
          participantId: participant.id,
          companyId: company.id,
          email: participant.email
        })
      );
    } catch (err) {
      next(err);
    }
  });

  router.post("/auth/register", async (req, res, next) => {
    try {
      const companyId = String(req.body?.companyId || "");
      const name = String(req.body?.name || "").trim();
      const email = String(req.body?.email || "").trim().toLowerCase();
      const dept = String(req.body?.dept || "").trim();

      if (!companyId || !name || !email || !dept) {
        return res.status(400).json({ error: "이름, 이메일, 부서를 모두 입력해 주세요." });
      }

      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) {
        return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });
      }

      if (matchesCompanyPmo(company, name, email)) {
        return res.status(409).json({
          error: "협력사 PMO로 등록된 계정입니다. 부서 등록 없이 로그인해 주세요."
        });
      }

      const exists = company.participants.find((p) => String(p.email || "").trim().toLowerCase() === email);
      if (exists) {
        return res.status(409).json({ error: "이미 등록된 이메일입니다. 기존 정보로 로그인해 주세요." });
      }

      const participant = {
        id: uid("p"),
        companyId: company.id,
        name,
        email,
        dept,
        status: "정상",
        summary: "",
        nextWeekPlan: "",
        instructorMemo: "",
        registeredAt: new Date().toISOString()
      };

      await applyChanges({ participants: { created: [participant] } });

      res.status(201).json(
        withToken({
          role: "participant",
          name: participant.name,
          email: participant.email,
          participantId: participant.id,
          companyId: company.id
        })
      );
    } catch (err) {
      next(err);
    }
  });

  router.get("/companies/:companyId/weekly-reports/:week", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const companyId = String(req.params.companyId || "");
      const weekNumber = Number(req.params.week);
      if (!companyId || !Number.isInteger(weekNumber) || weekNumber < 1) {
        return res.status(400).json({ error: "협력사와 주차가 필요합니다." });
      }
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });

      const saved = await getCompanyWeeklyReport(companyId, weekNumber);
      if (saved) {
        let report = normalizeReportDoc(saved, company);
        // Backfill the report's schedule snapshot once so later company
        // schedule edits cannot change status badges on a published reprint.
        if (report.status === "published" && !saved.source?.companySchedule) {
          const latest = await backfillCompanyWeeklyReportSource(report, saved);
          if (latest) report = normalizeReportDoc(latest, company);
        }
        if (report.status !== "published") {
          await refreshOpenDraft(report, company, weekNumber);
        }
        return res.json({
          ok: true,
          saved: true,
          assembled: false,
          currentWeek: getConsultingWeek(company.schedule?.startDate),
          report
        });
      }

      const assembled = assembleCompanyWeeklyReport(company, weekNumber);
      await applyNarrativeDraft(assembled, company);
      return res.json({
        ok: true,
        saved: false,
        assembled: true,
        currentWeek: getConsultingWeek(company.schedule?.startDate),
        report: assembled
      });
    } catch (err) {
      next(err);
    }
  });

  router.put("/companies/:companyId/weekly-reports/:week", async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const companyId = String(req.params.companyId || "");
      const weekNumber = Number(req.params.week);
      if (!companyId || !Number.isInteger(weekNumber) || weekNumber < 1) {
        return res.status(400).json({ error: "협력사와 주차가 필요합니다." });
      }
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });

      const existing = await getCompanyWeeklyReport(companyId, weekNumber);
      const incoming = normalizeReportDoc(
        {
          ...(existing || {}),
          ...(req.body || {}),
          id: existing?.id || companyWeeklyReportId(companyId, weekNumber),
          companyId,
          weekNumber,
          status: "draft"
        },
        company
      );
      const saved = await upsertCompanyWeeklyReport(incoming);
      res.json({ ok: true, saved: true, report: saved });
    } catch (err) {
      next(err);
    }
  });

  router.post("/companies/:companyId/weekly-reports/:week/assemble", async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const companyId = String(req.params.companyId || "");
      const weekNumber = Number(req.params.week);
      if (!companyId || !Number.isInteger(weekNumber) || weekNumber < 1) {
        return res.status(400).json({ error: "협력사와 주차가 필요합니다." });
      }
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });

      const existing = await getCompanyWeeklyReport(companyId, weekNumber);
      const current = existing
        ? normalizeReportDoc({ ...existing, ...(req.body || {}), companyId, weekNumber }, company)
        : normalizeReportDoc({ ...(req.body || {}), companyId, weekNumber }, company);
      const assembled = assembleCompanyWeeklyReport(company, weekNumber);
      const merged = mergeAssembledDraft(current, assembled);
      merged.status = "draft";
      const saved = await upsertCompanyWeeklyReport(merged);
      res.json({ ok: true, saved: true, assembled: true, report: saved });
    } catch (err) {
      next(err);
    }
  });

  router.post("/companies/:companyId/weekly-reports/:week/narrative", async (req, res, next) => {
    try {
      const companyId = String(req.params.companyId || "");
      const weekNumber = Number(req.params.week);
      if (!companyId || !Number.isInteger(weekNumber) || weekNumber < 1) {
        return res.status(400).json({ error: "협력사와 주차가 필요합니다." });
      }
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });

      const assembled = assembleCompanyWeeklyReport(company, weekNumber);
      const draft = await draftNarratives(company.name, assembled.body.taskRows);
      res.json({
        ok: true,
        weekSummary: draft.weekSummary,
        nextWeekPlan: draft.nextWeekPlan,
        narrativeSource: draft.source
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/companies/:companyId/weekly-reports/:week/publish", async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const companyId = String(req.params.companyId || "");
      const weekNumber = Number(req.params.week);
      if (!companyId || !Number.isInteger(weekNumber) || weekNumber < 1) {
        return res.status(400).json({ error: "협력사와 주차가 필요합니다." });
      }
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });

      const existing = await getCompanyWeeklyReport(companyId, weekNumber);
      const incoming = normalizeReportDoc(
        {
          ...(existing || assembleCompanyWeeklyReport(company, weekNumber)),
          ...(req.body || {}),
          id: existing?.id || companyWeeklyReportId(companyId, weekNumber),
          companyId,
          weekNumber,
          status: "published",
          publishedAt: new Date().toISOString()
        },
        company
      );
      const assembled = assembleCompanyWeeklyReport(company, weekNumber);
      if (!reportSourceIsCurrent(incoming, assembled)) {
        const refreshed = mergeAssembledDraft(incoming, assembled);
        refreshed.status = 'draft';
        refreshed.publishedAt = existing?.publishedAt || null;
        return res.status(409).json({
          error: '과제 원본이 변경되었거나 누락된 과제가 있어 초안을 갱신했습니다. 내용을 검토한 뒤 다시 발행해 주세요.',
          code: 'REPORT_SOURCE_CHANGED', report: refreshed
        });
      }
      incoming.body.ops = assembled.body.ops;
      incoming.status = "published";
      incoming.publishedAt = incoming.publishedAt || new Date().toISOString();
      const saved = await upsertCompanyWeeklyReport(incoming);
      await updateMeta({ lastReportRequestAt: saved.publishedAt });

      res.json({
        ok: true,
        saved: true,
        report: saved,
        requestedAt: saved.publishedAt
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/reports/publish", async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const companyId = String(req.body?.companyId || "");
      const note = String(req.body?.note || "").trim();
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);

      if (!company) {
        return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });
      }

      const requestedAt = new Date().toISOString();
      await updateMeta({ lastReportRequestAt: requestedAt });

      res.json({
        ok: true,
        message: "주간 레포트 PDF 발행 기록을 저장했습니다.",
        companyId,
        companyName: company.name,
        note,
        requestedAt
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/participants/sync", async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const data = await readData();
      const rows = data.companies.flatMap((company) =>
        company.participants.map((participant) => ({
          company: company.name,
          dept: participant.dept,
          name: participant.name,
          email: participant.email
        }))
      );

      const requestedAt = new Date().toISOString();
      await updateMeta({ lastParticipantSyncAt: requestedAt });

      res.json({
        ok: true,
        message: "참여자 명단 업데이트 요청을 전송했습니다. 스프레드시트 반영 여부를 확인해 주세요.",
        count: rows.length,
        companies: data.companies.length,
        requestedAt,
        rows
      });
    } catch (err) {
      next(err);
    }
  });

  // --- 참여자 출석체크 및 출석현황 관리 ---

  router.get("/attendance/summary", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      if (!requireAdmin(req, res)) return;
      const data = await readData();
      const { sessions, records } = await listAttendance();
      res.json({ ok: true, ...buildAttendanceSummary(data.companies, sessions, records) });
    } catch (err) {
      next(err);
    }
  });

  router.get("/companies/:companyId/attendance", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const companyId = String(req.params.companyId || "");
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });
      const { sessions, records } = await listAttendance(companyId);
      res.json({
        ok: true,
        ...buildCompanyAttendance(company, sessions, records, req.actor)
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/companies/:companyId/attendance/export.csv", async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      if (!["admin", "pmo"].includes(req.actor?.role)) {
        return res.status(403).json({ error: "관리자 또는 소속 협력사 PMO만 출석 현황을 다운로드할 수 있습니다." });
      }
      const companyId = String(req.params.companyId || "");
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });
      const { sessions, records } = await listAttendance(companyId);
      const csv = buildAttendanceCsv(company, sessions, records);
      const safeName = String(company.name || "company").replace(/[\\/:*?"<>|]/g, "_");
      const filename = `출석현황_${safeName}_${todayKstIso()}.csv`;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="attendance_${encodeURIComponent(company.id)}.csv"; filename*=UTF-8''${encodeURIComponent(filename)}`
      );
      res.send(csv);
    } catch (err) {
      next(err);
    }
  });

  router.post("/companies/:companyId/attendance/sessions", async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const companyId = String(req.params.companyId || "");
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });

      const sessionDate = String(req.body?.sessionDate || todayKstIso()).trim();
      if (!isIsoDate(sessionDate)) {
        return res.status(400).json({ error: "올바른 출석 일자(YYYY-MM-DD)를 입력해 주세요." });
      }
      const computedWeek = getConsultingWeek(
        company.schedule?.startDate,
        new Date(`${sessionDate}T12:00:00+09:00`)
      );
      const weekNumber =
        req.body?.weekNumber != null && req.body?.weekNumber !== ""
          ? Number(req.body.weekNumber)
          : computedWeek;
      if (!Number.isInteger(weekNumber) || weekNumber < 1) {
        return res.status(400).json({ error: "주차는 1 이상의 정수여야 합니다." });
      }
      const title = String(req.body?.title || "").trim() || `${weekNumber}주차 컨설팅`;
      const useCode = Boolean(req.body?.useCode);
      const parsedCode = parseCheckinCode(req.body?.checkinCode, { useCode });
      if (!parsedCode.ok) {
        return res.status(400).json({ error: parsedCode.error });
      }

      const session = await createAttendanceSession({
        id: uid("as"),
        companyId,
        sessionDate,
        weekNumber,
        title,
        status: "open",
        checkinCode: parsedCode.code,
        openedAt: new Date().toISOString(),
        closedAt: null
      });
      const { sessions, records } = await listAttendance(companyId);
      res.status(201).json({
        ok: true,
        session,
        attendance: buildCompanyAttendance(company, sessions, records, req.actor)
      });
    } catch (err) {
      next(err);
    }
  });

  router.patch("/companies/:companyId/attendance/sessions/:sessionId", async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const companyId = String(req.params.companyId || "");
      const sessionId = String(req.params.sessionId || "");
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });

      const existing = await getAttendanceSession(sessionId);
      if (!existing || existing.companyId !== companyId) {
        return res.status(404).json({ error: "출석 세션을 찾을 수 없습니다." });
      }

      const patch = {};
      if (req.body?.sessionDate !== undefined) {
        const nextDate = String(req.body.sessionDate || "").trim();
        if (!isIsoDate(nextDate)) {
          return res.status(400).json({ error: "올바른 출석 일자(YYYY-MM-DD)를 입력해 주세요." });
        }
        patch.sessionDate = nextDate;
      }
      if (req.body?.weekNumber !== undefined) {
        const nextWeek = Number(req.body.weekNumber);
        if (!Number.isInteger(nextWeek) || nextWeek < 1) {
          return res.status(400).json({ error: "주차는 1 이상의 정수여야 합니다." });
        }
        patch.weekNumber = nextWeek;
      }
      if (req.body?.title !== undefined) {
        const nextTitle = String(req.body.title || "").trim();
        if (!nextTitle) return res.status(400).json({ error: "회차명을 입력해 주세요." });
        patch.title = nextTitle;
      }
      if (req.body?.useCode !== undefined || req.body?.checkinCode !== undefined) {
        const useCode =
          req.body?.useCode !== undefined
            ? Boolean(req.body.useCode)
            : Boolean(String(req.body?.checkinCode || "").trim());
        const parsedCode = parseCheckinCode(
          useCode ? (req.body?.checkinCode ?? existing.checkinCode) : "",
          { useCode }
        );
        if (!parsedCode.ok) {
          return res.status(400).json({ error: parsedCode.error });
        }
        patch.checkinCode = parsedCode.code;
      }
      if (req.body?.status !== undefined) {
        const nextStatus = normalizeSessionStatus(req.body.status);
        if (!nextStatus) {
          return res.status(400).json({ error: "세션 상태는 open 또는 closed여야 합니다." });
        }
        patch.status = nextStatus;
        if (nextStatus === "closed") {
          patch.closedAt = new Date().toISOString();
        } else {
          patch.openedAt = new Date().toISOString();
          patch.closedAt = null;
        }
      }

      const updated = await updateAttendanceSession(sessionId, patch);
      if (patch.status === "closed" && req.body?.markUncheckedAbsent) {
        const { records: currentRecords } = await listAttendance(companyId);
        const sessionRecords = currentRecords.filter((r) => r.sessionId === sessionId);
        const recordedIds = new Set(sessionRecords.map((r) => r.participantId));
        const targets = targetParticipantsForCompany(company, currentRecords).filter(
          (p) => !recordedIds.has(p.id)
        );
        if (targets.length) {
          await upsertAttendanceRecords(
            targets.map((p) => ({
              id: uid("att"),
              sessionId,
              companyId,
              participantId: p.id,
              status: "absent",
              checkedInAt: null,
              checkedByRole: "admin",
              checkedByName: req.actor.name || "관리자",
              note: "미체크 마감 결석"
            }))
          );
        }
      }

      const { sessions, records } = await listAttendance(companyId);
      res.json({
        ok: true,
        session: updated,
        attendance: buildCompanyAttendance(company, sessions, records, req.actor)
      });
    } catch (err) {
      next(err);
    }
  });

  router.delete("/companies/:companyId/attendance/sessions/:sessionId", async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const companyId = String(req.params.companyId || "");
      const sessionId = String(req.params.sessionId || "");
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });

      const existing = await getAttendanceSession(sessionId);
      if (!existing || existing.companyId !== companyId) {
        return res.status(404).json({ error: "출석 세션을 찾을 수 없습니다." });
      }
      await deleteAttendanceSession(sessionId);
      const { sessions, records } = await listAttendance(companyId);
      res.json({
        ok: true,
        attendance: buildCompanyAttendance(company, sessions, records, req.actor)
      });
    } catch (err) {
      next(err);
    }
  });

  router.post("/companies/:companyId/attendance/sessions/:sessionId/checkin", async (req, res, next) => {
    try {
      const companyId = String(req.params.companyId || "");
      const sessionId = String(req.params.sessionId || "");
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });

      const participant = resolveActorParticipant(company, req.actor);
      if (!participant) {
        return res.status(403).json({ error: "참여자로 등록된 계정만 본인 출석 체크를 할 수 있습니다." });
      }

      const session = await getAttendanceSession(sessionId);
      if (!session || session.companyId !== companyId) {
        return res.status(404).json({ error: "출석 세션을 찾을 수 없습니다." });
      }
      if (session.status !== "open") {
        return res.status(409).json({ error: "마감된 출석 세션입니다. 관리자에게 문의해 주세요." });
      }

      const { records: currentRecords } = await listAttendance(companyId);
      const existingRecord = currentRecords.find(
        (r) => r.sessionId === sessionId && r.participantId === participant.id
      );

      if (existingRecord?.status === "present") {
        const { sessions, records } = await listAttendance(companyId);
        return res.json({
          ok: true,
          alreadyCheckedIn: true,
          record: existingRecord,
          attendance: buildCompanyAttendance(company, sessions, records, req.actor)
        });
      }

      if (session.checkinCode) {
        const submitted = String(req.body?.code ?? "").trim();
        if (!submitted) {
          return res.status(400).json({ error: "현장 인증코드 4자리를 입력해 주세요." });
        }
        if (submitted !== session.checkinCode) {
          return res.status(400).json({ error: "현장 인증코드가 일치하지 않습니다." });
        }
      }

      const [saved] = await upsertAttendanceRecords([
        {
          id: existingRecord?.id || uid("att"),
          sessionId,
          companyId,
          participantId: participant.id,
          status: "present",
          checkedInAt: new Date().toISOString(),
          checkedByRole: req.actor.role === "pmo" ? "pmo" : "participant",
          checkedByName: participant.name,
          note: existingRecord?.note || ""
        }
      ]);

      const { sessions, records } = await listAttendance(companyId);
      res.json({
        ok: true,
        alreadyCheckedIn: false,
        record: saved,
        attendance: buildCompanyAttendance(company, sessions, records, req.actor)
      });
    } catch (err) {
      next(err);
    }
  });

  router.put("/companies/:companyId/attendance/sessions/:sessionId/records/:participantId", async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const companyId = String(req.params.companyId || "");
      const sessionId = String(req.params.sessionId || "");
      const participantId = String(req.params.participantId || "");
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });

      const session = await getAttendanceSession(sessionId);
      if (!session || session.companyId !== companyId) {
        return res.status(404).json({ error: "출석 세션을 찾을 수 없습니다." });
      }
      const participant = (company.participants || []).find((p) => p.id === participantId);
      if (!participant) {
        return res.status(404).json({ error: "참여자를 찾을 수 없습니다." });
      }

      const status = normalizeAttendanceStatus(req.body?.status);
      if (!status) {
        return res.status(400).json({ error: "출석 상태는 출석(present) 또는 결석(absent)만 설정할 수 있습니다." });
      }
      const note = String(req.body?.note ?? "").trim().slice(0, 200);
      const { records: currentRecords } = await listAttendance(companyId);
      const existing = currentRecords.find(
        (r) => r.sessionId === sessionId && r.participantId === participantId
      );

      const [saved] = await upsertAttendanceRecords([
        {
          id: existing?.id || uid("att"),
          sessionId,
          companyId,
          participantId,
          status,
          checkedInAt:
            status === "present"
              ? existing?.checkedInAt || new Date().toISOString()
              : null,
          checkedByRole: "admin",
          checkedByName: req.actor.name || "관리자",
          note
        }
      ]);

      const { sessions, records } = await listAttendance(companyId);
      res.json({
        ok: true,
        record: saved,
        attendance: buildCompanyAttendance(company, sessions, records, req.actor)
      });
    } catch (err) {
      next(err);
    }
  });

  router.put("/companies/:companyId/attendance/sessions/:sessionId/records", async (req, res, next) => {
    try {
      if (!requireAdmin(req, res)) return;
      const companyId = String(req.params.companyId || "");
      const sessionId = String(req.params.sessionId || "");
      const data = await readData();
      const company = data.companies.find((c) => c.id === companyId);
      if (!company) return res.status(404).json({ error: "협력사를 찾을 수 없습니다." });

      const session = await getAttendanceSession(sessionId);
      if (!session || session.companyId !== companyId) {
        return res.status(404).json({ error: "출석 세션을 찾을 수 없습니다." });
      }

      const status = normalizeAttendanceStatus(req.body?.status);
      if (!status) {
        return res.status(400).json({ error: "출석 상태는 출석(present) 또는 결석(absent)만 설정할 수 있습니다." });
      }
      const note = String(req.body?.note ?? "").trim().slice(0, 200);
      const onlyUnchecked = Boolean(req.body?.onlyUnchecked);
      const requestedIds = Array.isArray(req.body?.participantIds)
        ? new Set(req.body.participantIds.map(String))
        : null;

      const { records: currentRecords } = await listAttendance(companyId);
      const existingByParticipant = new Map(
        currentRecords
          .filter((r) => r.sessionId === sessionId)
          .map((r) => [r.participantId, r])
      );
      const targets = targetParticipantsForCompany(company, currentRecords).filter((p) => {
        if (requestedIds && !requestedIds.has(p.id)) return false;
        if (onlyUnchecked && existingByParticipant.has(p.id)) return false;
        return true;
      });

      const nowIso = new Date().toISOString();
      if (targets.length) {
        await upsertAttendanceRecords(
          targets.map((p) => {
            const existing = existingByParticipant.get(p.id);
            return {
              id: existing?.id || uid("att"),
              sessionId,
              companyId,
              participantId: p.id,
              status,
              checkedInAt: status === "present" ? existing?.checkedInAt || nowIso : null,
              checkedByRole: "admin",
              checkedByName: req.actor.name || "관리자",
              note: note || existing?.note || ""
            };
          })
        );
      }

      const { sessions, records } = await listAttendance(companyId);
      res.json({
        ok: true,
        updatedCount: targets.length,
        attendance: buildCompanyAttendance(company, sessions, records, req.actor)
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createRouter, ADMIN_PASSWORD };
