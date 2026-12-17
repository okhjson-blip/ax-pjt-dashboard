let authToken = "";

const API = {
  setToken(token) {
    authToken = token || "";
  },

  async request(path, options = {}) {
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (authToken && !headers.Authorization) headers.Authorization = `Bearer ${authToken}`;
    const res = await fetch(`/api${path}`, {
      ...options,
      headers
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok) {
      const error = new Error(body?.error || "요청에 실패했습니다.");
      error.status = res.status;
      error.body = body;
      throw error;
    }
    return body;
  },

  health() {
    return this.request("/health");
  },

  getCompanies() { return this.request('/companies', {cache:'no-store'}); },

  session() { return this.request('/auth/session', {cache:'no-store'}); },

  getDashboard() {
    return this.request("/dashboard", { cache: "no-store" });
  },

  saveDashboardChanges(changes) {
    return this.request("/dashboard", {
      method: "PATCH",
      body: JSON.stringify({ changes })
    });
  },

  adminLogin(password) {
    return this.request("/auth/admin", {
      method: "POST",
      body: JSON.stringify({ password })
    });
  },

  participantLogin(payload) {
    return this.request("/auth/participant", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  participantRegister(payload) {
    return this.request("/auth/register", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  publishReport(payload) {
    return this.request("/reports/publish", {
      method: "POST",
      body: JSON.stringify(payload)
    });
  },

  getCompanyWeeklyReport(companyId, week) {
    return this.request(`/companies/${encodeURIComponent(companyId)}/weekly-reports/${week}`, { cache: "no-store" });
  },

  saveCompanyWeeklyReport(companyId, week, payload) {
    return this.request(`/companies/${encodeURIComponent(companyId)}/weekly-reports/${week}`, {
      method: "PUT",
      body: JSON.stringify(payload)
    });
  },

  assembleCompanyWeeklyReport(companyId, week, payload) {
    return this.request(`/companies/${encodeURIComponent(companyId)}/weekly-reports/${week}/assemble`, {
      method: "POST",
      body: JSON.stringify(payload || {})
    });
  },

  draftCompanyWeeklyNarrative(companyId, week) {
    return this.request(`/companies/${encodeURIComponent(companyId)}/weekly-reports/${week}/narrative`, {
      method: "POST",
      body: JSON.stringify({})
    });
  },

  publishCompanyWeeklyReport(companyId, week, payload) {
    return this.request(`/companies/${encodeURIComponent(companyId)}/weekly-reports/${week}/publish`, {
      method: "POST",
      body: JSON.stringify(payload || {})
    });
  },

  syncParticipants() {
    return this.request("/participants/sync", {
      method: "POST",
      body: JSON.stringify({})
    });
  },

  getAttendanceSummary() {
    return this.request("/attendance/summary", { cache: "no-store" });
  },

  getCompanyAttendance(companyId) {
    return this.request(`/companies/${encodeURIComponent(companyId)}/attendance`, { cache: "no-store" });
  },

  createAttendanceSession(companyId, payload) {
    return this.request(`/companies/${encodeURIComponent(companyId)}/attendance/sessions`, {
      method: "POST",
      body: JSON.stringify(payload || {})
    });
  },

  updateAttendanceSession(companyId, sessionId, payload) {
    return this.request(
      `/companies/${encodeURIComponent(companyId)}/attendance/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(payload || {})
      }
    );
  },

  deleteAttendanceSession(companyId, sessionId) {
    return this.request(
      `/companies/${encodeURIComponent(companyId)}/attendance/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "DELETE"
      }
    );
  },

  checkInAttendance(companyId, sessionId, payload = {}) {
    return this.request(
      `/companies/${encodeURIComponent(companyId)}/attendance/sessions/${encodeURIComponent(sessionId)}/checkin`,
      {
        method: "POST",
        body: JSON.stringify(payload || {})
      }
    );
  },

  setAttendanceRecord(companyId, sessionId, participantId, payload) {
    return this.request(
      `/companies/${encodeURIComponent(companyId)}/attendance/sessions/${encodeURIComponent(sessionId)}/records/${encodeURIComponent(participantId)}`,
      {
        method: "PUT",
        body: JSON.stringify(payload || {})
      }
    );
  },

  bulkSetAttendanceRecords(companyId, sessionId, payload) {
    return this.request(
      `/companies/${encodeURIComponent(companyId)}/attendance/sessions/${encodeURIComponent(sessionId)}/records`,
      {
        method: "PUT",
        body: JSON.stringify(payload || {})
      }
    );
  },

  async downloadCompanyAttendanceCsv(companyId) {
    const headers = {};
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    const res = await fetch(
      `/api/companies/${encodeURIComponent(companyId)}/attendance/export.csv`,
      { headers, cache: "no-store" }
    );
    if (!res.ok) {
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      const error = new Error(body?.error || "CSV 다운로드에 실패했습니다.");
      error.status = res.status;
      error.body = body;
      throw error;
    }
    const disposition = res.headers.get("content-disposition") || "";
    const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    const fallbackMatch = disposition.match(/filename="([^"]+)"/i);
    const filename = utf8Match
      ? decodeURIComponent(utf8Match[1])
      : fallbackMatch?.[1] || `출석현황_${companyId}.csv`;
    const blob = await res.blob();
    return { blob, filename };
  }
};
