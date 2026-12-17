const crypto = require("crypto");
const { countedParticipants, getConsultingWeek } = require("./weekly-report");

const VALID_ATTENDANCE_STATUSES = new Set(["present", "absent"]);
const VALID_SESSION_STATUSES = new Set(["open", "closed"]);

function todayKstIso(now = new Date()) {
  const korea = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${korea.getUTCFullYear()}-${pad(korea.getUTCMonth() + 1)}-${pad(korea.getUTCDate())}`;
}

function isIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const parsed = new Date(`${value}T00:00:00+09:00`);
  return !Number.isNaN(parsed.getTime());
}

function generateFourDigitCode() {
  return String(crypto.randomInt(0, 10000)).padStart(4, "0");
}

function parseCheckinCode(raw, { useCode = false } = {}) {
  const text = String(raw ?? "").trim();
  if (!useCode && !text) return { ok: true, code: "" };
  if (useCode && !text) return { ok: true, code: generateFourDigitCode() };
  if (!/^\d{4}$/.test(text)) {
    return { ok: false, error: "현장 인증코드는 숫자 4자리로 입력해 주세요." };
  }
  return { ok: true, code: text };
}

function normalizeAttendanceStatus(value) {
  const raw = String(value || "").trim().toLowerCase();
  return VALID_ATTENDANCE_STATUSES.has(raw) ? raw : null;
}

function normalizeSessionStatus(value) {
  const raw = String(value || "").trim().toLowerCase();
  return VALID_SESSION_STATUSES.has(raw) ? raw : null;
}

function sortSessions(sessions) {
  return [...(Array.isArray(sessions) ? sessions : [])].sort((a, b) => {
    const byDate = String(a.sessionDate || "").localeCompare(String(b.sessionDate || ""));
    if (byDate !== 0) return byDate;
    const byCreated = String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
    if (byCreated !== 0) return byCreated;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });
}

function targetParticipantsForCompany(company, records = []) {
  const base = countedParticipants(company);
  const includedIds = new Set(base.map((p) => p.id));
  const recordParticipantIds = new Set((records || []).map((r) => r.participantId));
  const extras = (company?.participants || []).filter(
    (p) => !includedIds.has(p.id) && recordParticipantIds.has(p.id)
  );
  return [...base, ...extras];
}

function cellStatus(session, record) {
  if (record?.status === "present") return "present";
  if (record?.status === "absent") return "absent";
  return session?.status === "closed" ? "absent" : "pending";
}

function computeConsecutiveAbsences(sortedSessions, recordsBySessionId) {
  let streak = 0;
  for (let i = sortedSessions.length - 1; i >= 0; i -= 1) {
    const session = sortedSessions[i];
    const status = cellStatus(session, recordsBySessionId.get(session.id));
    if (status === "pending") continue;
    if (status === "absent") {
      streak += 1;
      continue;
    }
    break;
  }
  return streak;
}

function resolveActorParticipant(company, actor) {
  if (!company || !actor) return null;
  if (actor.role === "participant" && actor.participantId) {
    return (company.participants || []).find((p) => p.id === actor.participantId) || null;
  }
  if (actor.role === "pmo" && actor.email) {
    const email = String(actor.email || "").trim().toLowerCase();
    return (
      (company.participants || []).find(
        (p) => String(p.email || "").trim().toLowerCase() === email
      ) || null
    );
  }
  return null;
}

function buildParticipantAttendanceRow(participant, sortedSessions, recordsByKey) {
  const recordsBySession = new Map();
  const cells = {};
  let presentCount = 0;
  let absentCount = 0;
  let pendingCount = 0;

  for (const session of sortedSessions) {
    const rec = recordsByKey.get(`${session.id}:${participant.id}`) || null;
    if (rec) recordsBySession.set(session.id, rec);
    const status = cellStatus(session, rec);
    if (status === "present") presentCount += 1;
    else if (status === "absent") absentCount += 1;
    else pendingCount += 1;
    cells[session.id] = {
      status,
      checkedInAt: rec?.checkedInAt || null,
      checkedByRole: rec?.checkedByRole || null,
      checkedByName: rec?.checkedByName || "",
      note: rec?.note || ""
    };
  }

  const totalSessions = sortedSessions.length;
  const rate = totalSessions > 0 ? Math.round((presentCount / totalSessions) * 100) : null;
  const consecutiveAbsences = computeConsecutiveAbsences(sortedSessions, recordsBySession);

  return {
    id: participant.id,
    name: participant.name,
    email: participant.email,
    dept: participant.dept || "",
    presentCount,
    absentCount,
    pendingCount,
    totalSessions,
    rate,
    consecutiveAbsences,
    cells
  };
}

function sanitizeSession(session, { includeCode = false, summary = null } = {}) {
  const base = {
    id: session.id,
    companyId: session.companyId,
    sessionDate: session.sessionDate,
    weekNumber: Number(session.weekNumber || 1),
    title: session.title || "",
    status: session.status === "closed" ? "closed" : "open",
    requiresCode: Boolean(session.checkinCode),
    openedAt: session.openedAt || null,
    closedAt: session.closedAt || null,
    createdAt: session.createdAt || null
  };
  if (includeCode) base.checkinCode = session.checkinCode || "";
  if (summary) base.summary = summary;
  return base;
}

function buildCompanyAttendance(company, rawSessions, rawRecords, actor, now = new Date()) {
  const sortedSessions = sortSessions(
    (rawSessions || []).filter((s) => s.companyId === company.id)
  );
  const validSessionIds = new Set(sortedSessions.map((s) => s.id));
  const companyRecords = (rawRecords || []).filter(
    (r) => r.companyId === company.id && validSessionIds.has(r.sessionId)
  );
  const recordsByKey = new Map(
    companyRecords.map((r) => [`${r.sessionId}:${r.participantId}`, r])
  );

  const isAdmin = actor?.role === "admin";
  const isPmo = actor?.role === "pmo";
  const canViewAll = isAdmin || isPmo;
  const linkedParticipant = resolveActorParticipant(company, actor);

  const targetParticipants = targetParticipantsForCompany(company, companyRecords);
  const allRows = targetParticipants.map((p) =>
    buildParticipantAttendanceRow(p, sortedSessions, recordsByKey)
  );

  let ownRow = linkedParticipant
    ? allRows.find((row) => row.id === linkedParticipant.id) ||
      buildParticipantAttendanceRow(linkedParticipant, sortedSessions, recordsByKey)
    : null;

  const sessionSummaries = new Map();
  if (canViewAll) {
    for (const session of sortedSessions) {
      let presentCount = 0;
      let absentCount = 0;
      let pendingCount = 0;
      for (const row of allRows) {
        const st = row.cells[session.id]?.status;
        if (st === "present") presentCount += 1;
        else if (st === "absent") absentCount += 1;
        else pendingCount += 1;
      }
      const targetCount = allRows.length;
      sessionSummaries.set(session.id, {
        presentCount,
        absentCount,
        pendingCount,
        targetCount,
        rate: targetCount > 0 ? Math.round((presentCount / targetCount) * 100) : null
      });
    }
  }

  const sessions = sortedSessions.map((session) =>
    sanitizeSession(session, {
      includeCode: isAdmin,
      summary: canViewAll ? sessionSummaries.get(session.id) : null
    })
  );

  const openSessions = sortedSessions
    .filter((s) => s.status === "open")
    .map((session) => {
      const sanitized = sanitizeSession(session, {
        includeCode: isAdmin,
        summary: canViewAll ? sessionSummaries.get(session.id) : null
      });
      if (ownRow) {
        const cell = ownRow.cells[session.id];
        sanitized.myStatus = cell?.status || "pending";
        sanitized.myCheckedInAt = cell?.checkedInAt || null;
      }
      return sanitized;
    });

  const consecutiveAbsentAlerts = (canViewAll ? allRows : ownRow ? [ownRow] : [])
    .filter((row) => row.consecutiveAbsences >= 2)
    .map((row) => ({
      participantId: row.id,
      name: row.name,
      dept: row.dept,
      email: row.email,
      consecutiveAbsences: row.consecutiveAbsences
    }))
    .sort((a, b) => b.consecutiveAbsences - a.consecutiveAbsences);

  let summary;
  if (canViewAll) {
    const totalSlots = sortedSessions.length * allRows.length;
    const presentSlots = allRows.reduce((sum, row) => sum + row.presentCount, 0);
    const absentSlots = allRows.reduce((sum, row) => sum + row.absentCount, 0);
    const pendingSlots = allRows.reduce((sum, row) => sum + row.pendingCount, 0);
    const latestSession = sortedSessions.length ? sortedSessions[sortedSessions.length - 1] : null;
    summary = {
      sessionCount: sortedSessions.length,
      openSessionCount: openSessions.length,
      closedSessionCount: sortedSessions.length - openSessions.length,
      targetCount: allRows.length,
      presentSlots,
      absentSlots,
      pendingSlots,
      rate: totalSlots > 0 ? Math.round((presentSlots / totalSlots) * 100) : null,
      latestSession: latestSession
        ? {
            id: latestSession.id,
            title: latestSession.title,
            sessionDate: latestSession.sessionDate,
            weekNumber: latestSession.weekNumber,
            status: latestSession.status,
            ...sessionSummaries.get(latestSession.id)
          }
        : null,
      consecutiveAbsentCount: consecutiveAbsentAlerts.length
    };
  } else {
    summary = {
      sessionCount: sortedSessions.length,
      openSessionCount: openSessions.length,
      closedSessionCount: sortedSessions.length - openSessions.length,
      ownPresentCount: ownRow?.presentCount || 0,
      ownAbsentCount: ownRow?.absentCount || 0,
      ownPendingCount: ownRow?.pendingCount || 0,
      ownRate: ownRow ? ownRow.rate : null,
      ownConsecutiveAbsences: ownRow?.consecutiveAbsences || 0
    };
  }

  return {
    companyId: company.id,
    companyName: company.name,
    currentWeek: getConsultingWeek(company.schedule?.startDate, now),
    today: todayKstIso(now),
    myParticipantId: linkedParticipant?.id || null,
    permissions: {
      canManage: isAdmin,
      canExportCsv: canViewAll,
      canCheckIn: Boolean(linkedParticipant)
    },
    sessions,
    openSessions,
    participants: canViewAll ? allRows : ownRow ? [ownRow] : [],
    summary,
    consecutiveAbsentAlerts
  };
}

function buildAttendanceSummary(companies, allSessions, allRecords) {
  const byCompany = {};
  for (const company of companies || []) {
    const sortedSessions = sortSessions(
      (allSessions || []).filter((s) => s.companyId === company.id)
    );
    const validSessionIds = new Set(sortedSessions.map((s) => s.id));
    const records = (allRecords || []).filter(
      (r) => r.companyId === company.id && validSessionIds.has(r.sessionId)
    );
    const recordsByKey = new Map(records.map((r) => [`${r.sessionId}:${r.participantId}`, r]));
    const targetParticipants = targetParticipantsForCompany(company, records);
    const rows = targetParticipants.map((p) =>
      buildParticipantAttendanceRow(p, sortedSessions, recordsByKey)
    );
    const totalSlots = sortedSessions.length * rows.length;
    const presentSlots = rows.reduce((sum, r) => sum + r.presentCount, 0);
    const openSessionCount = sortedSessions.filter((s) => s.status === "open").length;
    const consecutiveAbsentCount = rows.filter((r) => r.consecutiveAbsences >= 2).length;
    byCompany[company.id] = {
      companyId: company.id,
      sessionCount: sortedSessions.length,
      openSessionCount,
      targetCount: rows.length,
      presentSlots,
      rate: totalSlots > 0 ? Math.round((presentSlots / totalSlots) * 100) : null,
      consecutiveAbsentCount
    };
  }
  return { companies: byCompany };
}

function csvCell(value) {
  const text = String(value ?? "");
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function statusKoreanLabel(status) {
  if (status === "present") return "출석";
  if (status === "absent") return "결석";
  return "미체크";
}

function buildAttendanceCsv(company, rawSessions, rawRecords) {
  const data = buildCompanyAttendance(company, rawSessions, rawRecords, { role: "admin" });
  const header = [
    "협력사",
    "참여자",
    "부서",
    "이메일",
    "출석률(%)",
    "출석",
    "결석",
    "연속결석",
    ...data.sessions.map((s) => `${s.weekNumber}주차 ${s.title || "컨설팅"} (${s.sessionDate})`)
  ];
  const lines = [header.map(csvCell).join(",")];
  for (const row of data.participants) {
    const line = [
      company.name,
      row.name,
      row.dept,
      row.email,
      row.rate === null ? "-" : `${row.rate}%`,
      row.presentCount,
      row.absentCount,
      row.consecutiveAbsences >= 2 ? `${row.consecutiveAbsences}회` : "-",
      ...data.sessions.map((s) => {
        const cell = row.cells[s.id];
        const base = statusKoreanLabel(cell?.status);
        return cell?.note ? `${base} (${cell.note})` : base;
      })
    ];
    lines.push(line.map(csvCell).join(","));
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}

module.exports = {
  todayKstIso,
  isIsoDate,
  generateFourDigitCode,
  parseCheckinCode,
  normalizeAttendanceStatus,
  normalizeSessionStatus,
  sortSessions,
  targetParticipantsForCompany,
  cellStatus,
  computeConsecutiveAbsences,
  resolveActorParticipant,
  buildCompanyAttendance,
  buildAttendanceSummary,
  buildAttendanceCsv
};
