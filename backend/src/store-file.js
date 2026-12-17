const fs = require("fs");
const path = require("path");
const { createSeedData } = require("./seed-data");
const { uid } = require("./store-utils");
const { normalizeChanges, countChanges, applyChangesToNested } = require("./store-changes");

const DATA_DIR = path.join(__dirname, "..", "data");
const DATA_FILE = path.join(DATA_DIR, "dashboard.json");

function assertWritableFs() {
  if (process.env.VERCEL) {
    throw new Error(
      "Vercel 환경에서는 로컬 JSON 저장을 사용할 수 없습니다. SUPABASE_URL / SUPABASE_SECRET_KEY를 설정하세요."
    );
  }
}

function ensureDataFile() {
  assertWritableFs();
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DATA_FILE)) {
    writeDataSync(createSeedData());
  }
}

function writeDataSync(data) {
  assertWritableFs();
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  let existing = {};
  if (fs.existsSync(DATA_FILE)) {
    try {
      existing = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    } catch {
      existing = {};
    }
  }
  data.meta = data.meta || {};
  data.meta.lastSavedAt = new Date().toISOString();
  const replaceReports = Boolean(data.replaceCompanyWeeklyReports);
  delete data.replaceCompanyWeeklyReports;
  if (!replaceReports) {
    data.companyWeeklyReports = existing.companyWeeklyReports || [];
  } else if (!Array.isArray(data.companyWeeklyReports)) {
    data.companyWeeklyReports = existing.companyWeeklyReports || [];
  }
  const replaceSessions = Boolean(data.replaceAttendanceSessions);
  delete data.replaceAttendanceSessions;
  if (!replaceSessions) {
    data.attendanceSessions = existing.attendanceSessions || [];
  } else if (!Array.isArray(data.attendanceSessions)) {
    data.attendanceSessions = existing.attendanceSessions || [];
  }
  const replaceRecords = Boolean(data.replaceAttendanceRecords);
  delete data.replaceAttendanceRecords;
  if (!replaceRecords) {
    data.attendanceRecords = existing.attendanceRecords || [];
  } else if (!Array.isArray(data.attendanceRecords)) {
    data.attendanceRecords = existing.attendanceRecords || [];
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), "utf8");
  return data;
}

async function readData() {
  ensureDataFile();
  const raw = fs.readFileSync(DATA_FILE, "utf8");
  return JSON.parse(raw);
}

async function writeData(data) {
  return writeDataSync(data);
}

async function applyChanges(rawChanges, actor = null) {
  const changes = normalizeChanges(rawChanges);
  if (!countChanges(changes)) return;
  const data = await readData();
  if (actor) { const {assertActorActive,assertCanApply}=require('./access'); assertActorActive(actor,data); assertCanApply(actor,changes,data); }
  applyChangesToNested(data, changes);
  const deletedCompanies = new Set(changes.companies.deleted || []);
  const deletedParticipants = new Set(changes.participants.deleted || []);
  if (deletedCompanies.size || deletedParticipants.size) {
    const validCompanyIds = new Set((data.companies || []).map((c) => c.id));
    const validParticipantIds = new Set(
      (data.companies || []).flatMap((c) => (c.participants || []).map((p) => p.id))
    );
    data.attendanceSessions = (data.attendanceSessions || []).filter((s) => validCompanyIds.has(s.companyId));
    const validSessionIds = new Set(data.attendanceSessions.map((s) => s.id));
    data.attendanceRecords = (data.attendanceRecords || []).filter(
      (r) =>
        validCompanyIds.has(r.companyId) &&
        validSessionIds.has(r.sessionId) &&
        validParticipantIds.has(r.participantId)
    );
    data.replaceAttendanceSessions = true;
    data.replaceAttendanceRecords = true;
  }
  writeDataSync(data);
}

async function updateMeta(patch) {
  const data = await readData();
  data.meta = { ...(data.meta || {}), ...patch };
  return writeDataSync(data).meta;
}

async function resetData() {
  const seed = createSeedData();
  seed.companyWeeklyReports = [];
  seed.replaceCompanyWeeklyReports = true;
  seed.attendanceSessions = [];
  seed.replaceAttendanceSessions = true;
  seed.attendanceRecords = [];
  seed.replaceAttendanceRecords = true;
  return writeDataSync(seed);
}

async function getCompanyWeeklyReport(companyId, weekNumber) {
  const data = await readData();
  return (data.companyWeeklyReports || []).find(
    (row) => row.companyId === companyId && Number(row.weekNumber) === Number(weekNumber)
  ) || null;
}

async function backfillCompanyWeeklyReportSource(doc, saved) {
  // Synchronous read/compare/write keeps this metadata update indivisible
  // within the local JSON driver's process.
  ensureDataFile();
  const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  const current = (data.companyWeeklyReports || []).find(row => row.id === doc.id);
  if (current?.status === "published" && current.updatedAt === saved.updatedAt &&
      JSON.stringify(current.source || {}) === JSON.stringify(saved.source || {})) {
    current.source = doc.source;
    data.replaceCompanyWeeklyReports = true;
    writeDataSync(data);
  }
  return current || null;
}

async function upsertCompanyWeeklyReport(doc) {
  const data = await readData();
  const reports = Array.isArray(data.companyWeeklyReports) ? data.companyWeeklyReports : [];
  const idx = reports.findIndex(
    (row) => row.companyId === doc.companyId && Number(row.weekNumber) === Number(doc.weekNumber)
  );
  const next = { ...doc, updatedAt: new Date().toISOString() };
  if (idx >= 0) reports[idx] = { ...reports[idx], ...next };
  else reports.push(next);
  data.companyWeeklyReports = reports;
  data.replaceCompanyWeeklyReports = true;
  writeDataSync(data);
  return next;
}

async function listAttendance(companyId = null) {
  const data = await readData();
  const allSessions = Array.isArray(data.attendanceSessions) ? data.attendanceSessions : [];
  const allRecords = Array.isArray(data.attendanceRecords) ? data.attendanceRecords : [];
  const sessions = companyId ? allSessions.filter((s) => s.companyId === companyId) : allSessions.slice();
  const records = companyId ? allRecords.filter((r) => r.companyId === companyId) : allRecords.slice();
  return { sessions, records };
}

async function getAttendanceSession(sessionId) {
  const data = await readData();
  return (data.attendanceSessions || []).find((s) => s.id === sessionId) || null;
}

async function createAttendanceSession(session) {
  const data = await readData();
  const sessions = Array.isArray(data.attendanceSessions) ? data.attendanceSessions : [];
  const nowIso = new Date().toISOString();
  const created = {
    ...session,
    openedAt: session.openedAt || nowIso,
    closedAt: session.status === "closed" ? session.closedAt || nowIso : null,
    createdAt: session.createdAt || nowIso,
    updatedAt: nowIso
  };
  sessions.push(created);
  data.attendanceSessions = sessions;
  data.replaceAttendanceSessions = true;
  writeDataSync(data);
  return created;
}

async function updateAttendanceSession(sessionId, patch) {
  const data = await readData();
  const sessions = Array.isArray(data.attendanceSessions) ? data.attendanceSessions : [];
  const idx = sessions.findIndex((s) => s.id === sessionId);
  if (idx < 0) return null;
  const updated = {
    ...sessions[idx],
    ...patch,
    updatedAt: new Date().toISOString()
  };
  sessions[idx] = updated;
  data.attendanceSessions = sessions;
  data.replaceAttendanceSessions = true;
  writeDataSync(data);
  return updated;
}

async function deleteAttendanceSession(sessionId) {
  const data = await readData();
  const sessions = Array.isArray(data.attendanceSessions) ? data.attendanceSessions : [];
  const nextSessions = sessions.filter((s) => s.id !== sessionId);
  if (nextSessions.length === sessions.length) return false;
  const records = Array.isArray(data.attendanceRecords) ? data.attendanceRecords : [];
  data.attendanceSessions = nextSessions;
  data.attendanceRecords = records.filter((r) => r.sessionId !== sessionId);
  data.replaceAttendanceSessions = true;
  data.replaceAttendanceRecords = true;
  writeDataSync(data);
  return true;
}

async function upsertAttendanceRecords(incomingRecords) {
  const items = Array.isArray(incomingRecords) ? incomingRecords : [];
  if (!items.length) return [];
  const data = await readData();
  const records = Array.isArray(data.attendanceRecords) ? data.attendanceRecords : [];
  const nowIso = new Date().toISOString();
  const saved = [];
  for (const item of items) {
    const idx = records.findIndex(
      (r) => r.sessionId === item.sessionId && r.participantId === item.participantId
    );
    if (idx >= 0) {
      const next = {
        ...records[idx],
        ...item,
        id: records[idx].id,
        createdAt: records[idx].createdAt || nowIso,
        updatedAt: nowIso
      };
      records[idx] = next;
      saved.push(next);
    } else {
      const next = {
        ...item,
        id: item.id || uid("att"),
        createdAt: nowIso,
        updatedAt: nowIso
      };
      records.push(next);
      saved.push(next);
    }
  }
  data.attendanceRecords = records;
  data.replaceAttendanceRecords = true;
  writeDataSync(data);
  return saved;
}

module.exports = {
  DATA_FILE,
  readData,
  writeData,
  applyChanges,
  updateMeta,
  resetData,
  getCompanyWeeklyReport,
  upsertCompanyWeeklyReport,
  backfillCompanyWeeklyReportSource,
  listAttendance,
  getAttendanceSession,
  createAttendanceSession,
  updateAttendanceSession,
  deleteAttendanceSession,
  upsertAttendanceRecords,
  uid
};
