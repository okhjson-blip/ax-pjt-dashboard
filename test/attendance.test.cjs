const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const crypto = require("node:crypto");
const { createRequire } = require("node:module");
const { PGlite } = require("@electric-sql/pglite");

const root = path.resolve(__dirname, "..");

test("attendance SQL migration enforces present/absent only, uniqueness, cascade, and RLS", async () => {
  const db = new PGlite();
  try {
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls;");
    const dir = path.join(root, "supabase", "migrations");
    for (const file of fs.readdirSync(dir).sort().filter((f) => f.endsWith(".sql"))) {
      const sql = fs
        .readFileSync(path.join(dir, file), "utf8")
        .replace(/create extension if not exists pgcrypto;/i, "");
      await db.exec(sql);
    }

    await db.exec(`
      insert into public.companies(id, name, start_date) values ('c1', 'Alpha', '2026-07-06'), ('c2', 'Beta', '2026-07-13');
      insert into public.participants(id, company_id, name, email, dept)
        values ('p1', 'c1', 'Alice', 'alice@example.com', '기획'), ('p2', 'c2', 'Bob', 'bob@example.com', '개발');
      insert into public.attendance_sessions(id, company_id, session_date, week_number, title, status, checkin_code)
        values ('s1', 'c1', '2026-07-08', 1, '1주차 컨설팅', 'open', '4821'),
               ('s1-open', 'c1', '2026-07-09', 1, '1주차 1클릭', 'open', '');
    `);

    // checkin_code 형식 제약 검증 (빈 문자열 또는 숫자 4자리만 허용)
    for (const badCode of ["12ab", "123", "12345"]) {
      await assert.rejects(
        () =>
          db.query(
            "insert into public.attendance_sessions(id, company_id, session_date, week_number, title, status, checkin_code) values ($1, 'c1', '2026-07-10', 1, 'bad', 'open', $2)",
            [`s-bad-${badCode}`, badCode]
          ),
        (err) => err.code === "23514"
      );
    }

    await db.exec(`
      insert into public.attendance_records(id, session_id, company_id, participant_id, status)
        values ('r1', 's1', 'c1', 'p1', 'present');
    `);

    // 세션-기록 간 협력사 일치 복합 FK 검증 (c1 세션에 c2 기록 오기입 차단)
    await assert.rejects(
      () =>
        db.exec(
          "insert into public.attendance_records(id, session_id, company_id, participant_id, status) values ('r-cross', 's1', 'c2', 'p2', 'present')"
        ),
      (err) => err.code === "23503"
    );

    // 지각(late), 공결(excused) 미적용 검증
    for (const disallowed of ["late", "excused"]) {
      await assert.rejects(
        () =>
          db.query(
            "insert into public.attendance_records(id, session_id, company_id, participant_id, status) values ($1, 's1', 'c1', 'p1', $2)",
            [`r-${disallowed}`, disallowed]
          ),
        (err) => err.code === "23514"
      );
    }

    // (session_id, participant_id) UNIQUE 검증
    await assert.rejects(
      () =>
        db.exec(
          "insert into public.attendance_records(id, session_id, company_id, participant_id, status) values ('r-dup', 's1', 'c1', 'p1', 'absent')"
        ),
      (err) => err.code === "23505"
    );

    // RLS 활성화 확인
    const rls = await db.query(
      "select relname, relrowsecurity from pg_class where relname in ('attendance_sessions', 'attendance_records') order by relname"
    );
    assert.deepEqual(
      rls.rows.map((r) => [r.relname, r.relrowsecurity]),
      [
        ["attendance_records", true],
        ["attendance_sessions", true]
      ]
    );

    // 회사 삭제 시 cascade 검증
    await db.exec("delete from public.companies where id = 'c1'");
    assert.equal((await db.query("select count(*)::int as n from public.attendance_sessions")).rows[0].n, 0);
    assert.equal((await db.query("select count(*)::int as n from public.attendance_records")).rows[0].n, 0);
  } finally {
    await db.close();
  }
});

test("attendance API end-to-end: 1-click, 4-digit code, PMO read-only + CSV, consecutive absences, and UI", async () => {
  const pw = crypto.randomUUID();
  process.env.ADMIN_PASSWORD = pw;
  process.env.SESSION_SECRET = crypto.randomUUID();
  process.env.SUPABASE_URL = "";
  process.env.SUPABASE_SECRET_KEY = "";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "";

  // Isolate dashboard.json in a temporary backup so live workspace data is untouched
  const dataFile = path.join(root, "backend", "data", "dashboard.json");
  const hadOriginal = fs.existsSync(dataFile);
  const originalContent = hadOriginal ? fs.readFileSync(dataFile, "utf8") : null;

  const seed = {
    companies: [
      {
        id: "c1",
        name: "AX 제조혁신",
        schedule: { startDate: "2026-07-06", kickoffDate: "2026-07-08", endDate: "2026-09-04" },
        pmo: { members: [{ name: "한지민", position: "팀장", email: "pmo@example.com" }] },
        notices: [],
        participantUpdateRequest: { pending: false, message: "", requestedAt: null, acknowledgedAt: null },
        participants: [
          {
            id: "p1",
            name: "김민준",
            email: "minjun@example.com",
            dept: "생산기획",
            status: "정상",
            tasks: [{ id: "t1", name: "공정 데이터 수집", progress: 80, reportCompleted: true, weeklyReports: [] }]
          },
          {
            id: "p2",
            name: "이서연",
            email: "seoyeon@example.com",
            dept: "품질관리",
            status: "정상",
            tasks: [{ id: "t2", name: "검사 데이터 정제", progress: 75, reportCompleted: true, weeklyReports: [] }]
          }
        ]
      },
      {
        id: "c2",
        name: "스마트 리테일랩",
        schedule: { startDate: "2026-07-13", kickoffDate: "2026-07-15", endDate: "2026-09-11" },
        pmo: { members: [] },
        notices: [],
        participantUpdateRequest: { pending: false, message: "", requestedAt: null, acknowledgedAt: null },
        participants: [
          {
            id: "p3",
            name: "최유진",
            email: "yujin@example.com",
            dept: "CRM",
            status: "정상",
            tasks: [{ id: "t3", name: "고객 세그먼트", progress: 60, reportCompleted: true, weeklyReports: [] }]
          }
        ]
      }
    ],
    meta: {},
    companyWeeklyReports: [],
    attendanceSessions: [],
    attendanceRecords: []
  };

  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  fs.writeFileSync(dataFile, JSON.stringify(seed, null, 2), "utf8");

  const appRequire = createRequire(path.join(root, "package.json"));
  const { createApp } = appRequire("./backend/src/app");
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const tokens = {};
  async function req(url, role, method = "GET", body = null) {
    const headers = { "Content-Type": "application/json" };
    if (role && tokens[role]) headers.Authorization = `Bearer ${tokens[role]}`;
    const res = await fetch(`${base}/api${url}`, {
      method,
      headers,
      ...(body != null ? { body: JSON.stringify(body) } : {})
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: res.status, headers: res.headers, body: parsed, text };
  }

  try {
    // 1. Login admin, PMO, participant p1, participant p2
    const adminLogin = await req("/auth/admin", null, "POST", { password: pw });
    assert.equal(adminLogin.status, 200);
    tokens.admin = adminLogin.body.token;

    const pmoLogin = await req("/auth/participant", null, "POST", {
      companyId: "c1",
      name: "한지민",
      email: "pmo@example.com"
    });
    assert.equal(pmoLogin.status, 200);
    assert.equal(pmoLogin.body.role, "pmo");
    tokens.pmo = pmoLogin.body.token;

    const p1Login = await req("/auth/participant", null, "POST", {
      companyId: "c1",
      name: "김민준",
      email: "minjun@example.com"
    });
    assert.equal(p1Login.status, 200);
    tokens.p1 = p1Login.body.token;

    const p2Login = await req("/auth/participant", null, "POST", {
      companyId: "c1",
      name: "이서연",
      email: "seoyeon@example.com"
    });
    assert.equal(p2Login.status, 200);
    tokens.p2 = p2Login.body.token;

    // 2. Admin creates 1-click session (useCode: false)
    const s1Res = await req("/companies/c1/attendance/sessions", "admin", "POST", {
      sessionDate: "2026-07-08",
      weekNumber: 1,
      title: "1주차 컨설팅",
      useCode: false
    });
    assert.equal(s1Res.status, 201);
    const s1Id = s1Res.body.session.id;
    assert.equal(s1Res.body.session.checkinCode, "");

    // PMO cannot create/edit/delete sessions or edit records
    assert.equal(
      (await req("/companies/c1/attendance/sessions", "pmo", "POST", { sessionDate: "2026-07-08" })).status,
      403
    );
    assert.equal(
      (await req(`/companies/c1/attendance/sessions/${s1Id}`, "pmo", "PATCH", { status: "closed" })).status,
      403
    );
    assert.equal(
      (await req(`/companies/c1/attendance/sessions/${s1Id}/records/p1`, "pmo", "PUT", { status: "present" })).status,
      403
    );
    assert.equal(
      (await req(`/companies/c1/attendance/sessions/${s1Id}/records`, "pmo", "PUT", { status: "present" })).status,
      403
    );
    assert.equal(
      (await req(`/companies/c1/attendance/sessions/${s1Id}`, "pmo", "DELETE")).status,
      403
    );

    // Participant p1 checks in with 1 click
    const check1 = await req(`/companies/c1/attendance/sessions/${s1Id}/checkin`, "p1", "POST", {});
    assert.equal(check1.status, 200);
    assert.equal(check1.body.alreadyCheckedIn, false);
    assert.equal(check1.body.record.status, "present");

    // Idempotent repeat check-in
    const check1Again = await req(`/companies/c1/attendance/sessions/${s1Id}/checkin`, "p1", "POST", {});
    assert.equal(check1Again.status, 200);
    assert.equal(check1Again.body.alreadyCheckedIn, true);
    assert.equal(check1Again.body.record.checkedInAt, check1.body.record.checkedInAt);

    // Close session 1 with markUncheckedAbsent: true -> p2 becomes absent
    const close1 = await req(`/companies/c1/attendance/sessions/${s1Id}`, "admin", "PATCH", {
      status: "closed",
      markUncheckedAbsent: true
    });
    assert.equal(close1.status, 200);
    assert.equal(close1.body.attendance.summary.rate, 50);

    // Closed session rejects participant check-in with 409
    assert.equal(
      (await req(`/companies/c1/attendance/sessions/${s1Id}/checkin`, "p2", "POST", {})).status,
      409
    );

    // 3. Admin creates session 2 WITH 4-digit現場 인증코드
    const badCodeCreate = await req("/companies/c1/attendance/sessions", "admin", "POST", {
      sessionDate: "2026-07-15",
      weekNumber: 2,
      title: "2주차 컨설팅",
      useCode: true,
      checkinCode: "12ab"
    });
    assert.equal(badCodeCreate.status, 400);

    const s2Res = await req("/companies/c1/attendance/sessions", "admin", "POST", {
      sessionDate: "2026-07-15",
      weekNumber: 2,
      title: "2주차 컨설팅",
      useCode: true,
      checkinCode: "4821"
    });
    assert.equal(s2Res.status, 201);
    const s2Id = s2Res.body.session.id;

    // Verify checkinCode is exposed ONLY to admin, NEVER to PMO or participant
    const adminAtt = await req("/companies/c1/attendance", "admin");
    assert.equal(adminAtt.body.sessions.find((s) => s.id === s2Id).checkinCode, "4821");

    const pmoAtt = await req("/companies/c1/attendance", "pmo");
    assert.equal(pmoAtt.status, 200);
    assert.equal(pmoAtt.body.permissions.canManage, false);
    assert.equal(pmoAtt.body.permissions.canExportCsv, true);
    assert.equal(pmoAtt.body.sessions.find((s) => s.id === s2Id).requiresCode, true);
    assert.equal(pmoAtt.body.sessions.find((s) => s.id === s2Id).checkinCode, undefined);

    const p1Att = await req("/companies/c1/attendance", "p1");
    assert.equal(p1Att.status, 200);
    assert.equal(p1Att.body.participants.length, 1);
    assert.equal(p1Att.body.participants[0].id, "p1");
    assert.equal(p1Att.body.sessions.find((s) => s.id === s2Id).checkinCode, undefined);

    // Wrong / missing code rejected; correct code succeeds
    assert.equal(
      (await req(`/companies/c1/attendance/sessions/${s2Id}/checkin`, "p1", "POST", {})).status,
      400
    );
    assert.equal(
      (await req(`/companies/c1/attendance/sessions/${s2Id}/checkin`, "p1", "POST", { code: "0000" })).status,
      400
    );
    const check2 = await req(`/companies/c1/attendance/sessions/${s2Id}/checkin`, "p1", "POST", { code: "4821" });
    assert.equal(check2.status, 200);
    assert.equal(check2.body.record.status, "present");

    // Open session does NOT falsely trigger consecutive absence for p2 yet
    const midAtt = await req("/companies/c1/attendance", "admin");
    assert.equal(midAtt.body.consecutiveAbsentAlerts.length, 0);

    // Disallowed statuses (late/excused) rejected with 400
    assert.equal(
      (await req(`/companies/c1/attendance/sessions/${s2Id}/records/p2`, "admin", "PUT", { status: "late" })).status,
      400
    );
    assert.equal(
      (await req(`/companies/c1/attendance/sessions/${s2Id}/records/p2`, "admin", "PUT", { status: "excused" })).status,
      400
    );

    // Close session 2 -> p2 now has 2 consecutive absences!
    const close2 = await req(`/companies/c1/attendance/sessions/${s2Id}`, "admin", "PATCH", {
      status: "closed",
      markUncheckedAbsent: true
    });
    assert.equal(close2.status, 200);
    assert.equal(close2.body.attendance.consecutiveAbsentAlerts.length, 1);
    assert.equal(close2.body.attendance.consecutiveAbsentAlerts[0].participantId, "p2");
    assert.equal(close2.body.attendance.consecutiveAbsentAlerts[0].consecutiveAbsences, 2);

    // Participant p1 must NOT see p2's consecutive absence alert; p2 sees only self
    const p1After = await req("/companies/c1/attendance", "p1");
    assert.equal(p1After.body.consecutiveAbsentAlerts.length, 0);
    const p2After = await req("/companies/c1/attendance", "p2");
    assert.equal(p2After.body.consecutiveAbsentAlerts.length, 1);
    assert.equal(p2After.body.consecutiveAbsentAlerts[0].participantId, "p2");

    // 4. CSV download: allowed for admin and PMO (own company), denied for participant & cross-company PMO
    const pmoCsv = await req("/companies/c1/attendance/export.csv", "pmo");
    assert.equal(pmoCsv.status, 200);
    assert.match(pmoCsv.headers.get("content-type") || "", /text\/csv/i);
    assert(pmoCsv.text.includes("김민준"));
    assert(pmoCsv.text.includes("이서연"));
    assert(pmoCsv.text.includes("100%"));
    assert(pmoCsv.text.includes("2회"));

    assert.equal((await req("/companies/c2/attendance/export.csv", "pmo")).status, 403);
    assert.equal((await req("/companies/c1/attendance/export.csv", "p1")).status, 403);

    // 5. Admin summary endpoint
    assert.equal((await req("/attendance/summary", "pmo")).status, 403);
    assert.equal((await req("/attendance/summary", "p1")).status, 403);
    const summaryRes = await req("/attendance/summary", "admin");
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.body.companies.c1.rate, 50);
    assert.equal(summaryRes.body.companies.c1.sessionCount, 2);
    assert.equal(summaryRes.body.companies.c2.rate, null);

    // 6. Frontend UI rendering verification (Admin card rate, Ops Check consecutive absence, Personal check-in, PMO read-only)
    const s3Res = await req("/companies/c1/attendance/sessions", "admin", "POST", {
      sessionDate: "2026-07-22",
      weekNumber: 3,
      title: "3주차 컨설팅",
      useCode: true,
      checkinCode: "7391"
    });
    assert.equal(s3Res.status, 201);

    const adminFullAtt = (await req("/companies/c1/attendance", "admin")).body;
    const pmoFullAtt = (await req("/companies/c1/attendance", "pmo")).body;
    const p2FullAtt = (await req("/companies/c1/attendance", "p2")).body;
    const summaryMap = (await req("/attendance/summary", "admin")).body.companies;

    const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    const elements = {};
    const ctx = vm.createContext({
      console,
      Date,
      setTimeout,
      clearTimeout,
      API: { setToken: () => {} },
      localStorage: storage,
      sessionStorage: storage,
      window: { alert: () => {}, confirm: () => true },
      document: {
        getElementById: (id) => (elements[id] ||= { innerHTML: "", addEventListener: () => {} }),
        addEventListener: () => {},
        querySelector: () => null,
        querySelectorAll: () => []
      }
    });
    vm.runInContext(fs.readFileSync(path.join(root, "public/js/task-access.js"), "utf8"), ctx);
    vm.runInContext(fs.readFileSync(path.join(root, "public/js/weekly-report-state.js"), "utf8"), ctx);
    vm.runInContext(fs.readFileSync(path.join(root, "public/js/utils.js"), "utf8"), ctx);
    const appSrc = fs
      .readFileSync(path.join(root, "public/js/app.js"), "utf8")
      .replace(
        /  bootstrap\(\);\s*\}\)\(\);\s*$/,
        "globalThis.audit={state,applyDashboardData,renderShell,renderAdminDashboard,renderCompanyHub,renderPersonalDashboard,renderAttendanceView,renderTopActions};})();"
      );
    vm.runInContext(appSrc, ctx);
    const a = ctx.audit;
    a.applyDashboardData(structuredClone(seed));

    // Admin dashboard card displays attendance rate + 2-level tree sidebar structure
    a.state.auth = { role: "admin", name: "관리자" };
    a.state.view = "admin";
    a.state.selectedCompanyId = "c1";
    a.state.attendanceSummary = summaryMap;
    a.state.attendanceByCompany = { c1: adminFullAtt };
    a.renderShell();
    const shellHtml = elements.app.innerHTML;
    assert(shellHtml.includes('data-action="toggle-nav-group" data-group="company"'));
    assert(shellHtml.includes('data-view="company" data-section="ops"'));
    assert(shellHtml.includes('data-view="company" data-section="tasks"'));
    assert(shellHtml.includes('data-action="toggle-nav-group" data-group="personal"'));
    const idxAtt = shellHtml.indexOf('data-view="personal" data-section="attendance"');
    const idxTasks = shellHtml.indexOf('data-view="personal" data-section="tasks"');
    const idxReport = shellHtml.indexOf('data-view="personal" data-section="report"');
    assert(idxAtt > 0 && idxTasks > idxAtt && idxReport > idxTasks);
    assert(!shellHtml.includes('data-view="attendance"'));
    const adminHtml = a.renderAdminDashboard();
    assert(adminHtml.includes("출석률"));
    assert(adminHtml.includes('data-action="open-company-attendance"'));

    // Company hub split: ops (운영 요약, PMO, 공지사항, 운영체크) vs tasks (과제별 진척현황)
    a.state.view = "company";
    a.state.companySection = "ops";
    const hubOpsHtml = a.renderCompanyHub();
    assert(hubOpsHtml.includes("협력사 운영 요약"));
    assert(hubOpsHtml.includes("협력사 PMO"));
    assert(hubOpsHtml.includes("공지사항"));
    assert(hubOpsHtml.includes("운영 체크"));
    assert(hubOpsHtml.includes("연속 결석 (2회)"));
    assert(hubOpsHtml.includes("2회 연속"));
    assert(!hubOpsHtml.includes("과제별 진척현황"));

    a.state.companySection = "tasks";
    const hubTasksHtml = a.renderCompanyHub();
    assert(hubTasksHtml.includes("과제별 진척현황"));
    assert(hubTasksHtml.includes("공정 데이터 수집"));
    assert(!hubTasksHtml.includes("협력사 운영 요약"));

    // PMO attendance view under personal > attendance has CSV export and NO admin mutation actions
    a.state.auth = { role: "pmo", name: "한지민", email: "pmo@example.com", companyId: "c1", participantId: null };
    a.state.view = "personal";
    a.state.personalSection = "attendance";
    a.state.attendanceByCompany = { c1: pmoFullAtt };
    const pmoViewHtml = a.renderTopActions() + a.renderPersonalDashboard();
    assert(pmoViewHtml.includes('data-action="export-attendance-csv"'));
    assert(!pmoViewHtml.includes('data-action="open-add-attendance-session"'));
    assert(!pmoViewHtml.includes('data-action="open-attendance-record-modal"'));
    assert(!pmoViewHtml.includes("7391"));

    // Participant personal dashboard split: tasks / report / attendance
    a.state.auth = { role: "participant", name: "이서연", email: "seoyeon@example.com", companyId: "c1", participantId: "p2" };
    a.state.view = "personal";
    a.state.selectedParticipantId = "p2";
    a.state.attendanceByCompany = { c1: p2FullAtt };

    a.state.personalSection = "tasks";
    const personalTasksHtml = a.renderPersonalDashboard();
    assert(personalTasksHtml.includes("<h3>전체 현황</h3>"));
    assert(!personalTasksHtml.includes("참여자 전체 현황"));
    assert(personalTasksHtml.includes("<h3>주차별 진척 현황</h3>"));
    assert(!personalTasksHtml.includes("AX 제조혁신 · 품질관리 · seoyeon@example.com"));
    assert(personalTasksHtml.includes("과제 목록"));
    assert(!personalTasksHtml.includes('id="weekly-summary"'));
    assert(!personalTasksHtml.includes("내 출석 이력"));

    a.state.personalSection = "report";
    const personalReportHtml = a.renderPersonalDashboard();
    assert(personalReportHtml.includes('id="weekly-summary"'));
    assert(personalReportHtml.includes('id="report-week"'));
    assert(!personalReportHtml.includes("<h3>전체 현황</h3>"));
    assert(!personalReportHtml.includes("<h3>주차별 진척 현황</h3>"));
    assert(!personalReportHtml.includes("일정 목표 달성율"));
    assert(!personalReportHtml.includes("<h3>과제 목록</h3>"));

    a.state.personalSection = "attendance";
    const personalAttHtml = a.renderPersonalDashboard();
    assert(personalAttHtml.includes("진행 중인 출석 체크"));
    assert(personalAttHtml.includes('data-action="attendance-checkin"'));
    assert(personalAttHtml.includes("checkin-code-view-"));
    assert(personalAttHtml.includes("2회 연속 결석"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (hadOriginal) fs.writeFileSync(dataFile, originalContent, "utf8");
    else if (fs.existsSync(dataFile)) fs.unlinkSync(dataFile);
  }
});
