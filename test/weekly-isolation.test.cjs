const test = require('node:test');
const assert = require('node:assert/strict');
const { getConsultingWeek, reportForWeek } = require('../public/js/weekly-report-state');
const { assembleCompanyWeeklyReport } = require('../backend/src/weekly-report');
const { scopeDashboard } = require('../backend/src/access');

const start = '2026-10-28';
const before = new Date('2026-11-03T23:59:59+09:00');
const after = new Date('2026-11-04T00:00:00+09:00');
const task = () => ({id:'t1', progress:65, workStatus:'구축', weeklySummary:'지난주 보고',
  nextWeekPlan:'지난주 계획', instructorFeedback:'지난주 피드백', reportCompleted:true,
  weeklyReports:[{weekNumber:1, progress:40, weeklySummary:'지난주 보고',
    nextWeekPlan:'지난주 계획', instructorFeedback:'지난주 피드백', reportCompleted:true}]});

test('new consulting week clears weekly text and completion while retaining task progress', () => {
  assert.equal(getConsultingWeek(start, before), 1);
  assert.equal(getConsultingWeek(start, after), 2);
  const t = task(), original = structuredClone(t);
  const view = reportForWeek(t, 2, 2);
  for (const key of ['weeklySummary','weeklyDetail','weeklyIssues','nextWeekPlan','instructorFeedback']) assert.equal(view[key], '');
  assert.equal(view.reportCompleted, false);
  assert.equal(view.progress, 65);
  assert.equal(view.workStatus, '구축');
  assert.equal(view.missing, true);
  assert.deepEqual(t, original);
  assert.equal(reportForWeek(t, 1, 2).progress, 40);
  assert.equal(reportForWeek(t, 1, 2).instructorFeedback, '지난주 피드백');
  assert.equal(reportForWeek(t, 3, 2), null);
});

test('saving progress into a new snapshot cannot copy legacy feedback or completion', () => {
  const t = task();
  t.weeklyReports.push({weekNumber:2, ...reportForWeek(t, 2, 2), progress:70});
  const current = reportForWeek(t, 2, 2);
  assert.equal(current.instructorFeedback, '');
  assert.equal(current.reportCompleted, false);
  assert.equal(current.weeklySummary, '');
  assert.equal(t.weeklyReports[0].instructorFeedback, '지난주 피드백');
});

test('current snapshot supplies weekly content even when legacy fields disagree', () => {
  const t = task();
  t.weeklyReports.push({weekNumber:2, weeklySummary:'이번 주 보고', reportCompleted:true, progress:60});
  assert.equal(reportForWeek(t, 2, 2).weeklySummary, '이번 주 보고');
  assert.equal(reportForWeek(t, 2, 2).instructorFeedback, '');
  assert.equal(reportForWeek(t, 2, 2).reportCompleted, true);
});

test('company assembly excludes previous weekly text but retains current task progress', () => {
  const c = {id:'c1', name:'회사', schedule:{startDate:start}, participants:[{id:'p1',tasks:[task()]}]};
  const doc = assembleCompanyWeeklyReport(c, 2, after);
  assert.equal(doc.body.taskRows[0].weeklyProgress, '');
  assert.equal(doc.body.taskRows[0].nextPlan, '');
  assert.equal(doc.body.taskRows[0].progress, 65);
  assert.equal(doc.source.tasks[0].reportCompleted, false);
});

test('participant hub exposes only current-week status without private weekly content', () => {
  const t = task();
  const c = {id:'c1',schedule:{startDate:start},participants:[{id:'p1',email:'a@b.com',tasks:[t]}]};
  const actor = {role:'participant',companyId:'c1',participantId:'p1',email:'a@b.com'};
  const hub = scopeDashboard(actor, {companies:[c]}, after).hubCompanies[0].participants[0].tasks[0];
  assert.equal(hub.reportCompleted, false);
  assert.equal(hub.hasInstructorFeedback, false);
  assert.equal(hub.reportWeekNumber, 2);
  assert.equal(hub.weeklyReports, undefined);
  assert.equal(hub.instructorFeedback, undefined);
});
