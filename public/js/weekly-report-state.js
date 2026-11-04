(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DashboardWeeklyReport = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  function getConsultingWeek(startDate, now = new Date()) {
    if (!startDate) {
      // Use Korean calendar dates on both Vercel (UTC) and the browser.
      const korea = new Date(now.getTime() + 9 * 60 * 60 * 1000);
      const yearStart = Date.UTC(korea.getUTCFullYear(), 0, 1);
      const day = new Date(yearStart).getUTCDay();
      return Math.max(1, Math.ceil((korea.getTime() - yearStart + day * 86400000) / 604800000));
    }
    const start = new Date(`${startDate}T00:00:00+09:00`);
    if (Number.isNaN(start.getTime()) || now < start) return 1;
    return Math.floor((now.getTime() - start.getTime()) / 604800000) + 1;
  }

  function reportForWeek(task, weekNumber, currentWeek) {
    if (!task) return null;
    const week = Number(weekNumber);
    const current = week === Number(currentWeek);
    const snapshot = (task.weeklyReports || []).find(row => Number(row.weekNumber) === week);
    if (!snapshot && !current) return null;
    // Legacy task text has no week identity and must never seed a new week.
    const source = snapshot || {};
    const summaryOnly = Number(task.reportWeekNumber) === week;
    return {
      progress: Number((current ? task.progress : source.progress) || 0),
      weeklySummary: source.weeklySummary || '',
      weeklyDetail: source.weeklyDetail || '',
      weeklyIssues: source.weeklyIssues || '',
      nextWeekPlan: source.nextWeekPlan || '',
      instructorFeedback: source.instructorFeedback || '',
      workStatus: (current ? task.workStatus : source.workStatus || task.workStatus) || '개발',
      reportCompleted: Boolean(summaryOnly ? task.reportCompleted : source.reportCompleted),
      hasInstructorFeedback: summaryOnly ? Boolean(task.hasInstructorFeedback) : Boolean(String(source.instructorFeedback || '').trim()),
      savedAt: source.savedAt || null,
      missing: !snapshot && !summaryOnly
    };
  }

  return { getConsultingWeek, reportForWeek };
});
