const test=require('node:test');
const assert=require('node:assert/strict');
const {assembleCompanyWeeklyReport,mergeAssembledDraft}=require('../backend/src/weekly-report');
const now=new Date('2026-10-21T03:00:00Z');
function company(){return {id:'c1',name:'Company',schedule:{startDate:'2026-09-08'},participants:[{id:'p1',name:'Owner',tasks:Array.from({length:9},(_,i)=>({id:'t'+i,name:'Task '+i,progress:50,weeklyReports:[{weekNumber:7,progress:50,weeklySummary:'Original '+i,nextWeekPlan:'Plan '+i}]}))}]};}
test('reassembly adds all four missing tasks by task ID',()=>{
 const c=company(),fresh=assembleCompanyWeeklyReport(c,7,now),saved=structuredClone(fresh);
 saved.body.taskRows=saved.body.taskRows.slice(0,5);
 const result=mergeAssembledDraft(saved,fresh);
 assert.deepEqual(result.body.taskRows.map(r=>r.taskId),fresh.body.taskRows.map(r=>r.taskId));
});
test('reassembly refreshes source values while preserving manual edits',()=>{
 const c=company(),saved=assembleCompanyWeeklyReport(c,7,now);
 saved.body.taskRows[0].nextPlan='Manual plan';
 c.participants[0].tasks[0].progress=80;
 c.participants[0].tasks[0].weeklyReports[0].weeklySummary='Updated summary';
 const result=mergeAssembledDraft(saved,assembleCompanyWeeklyReport(c,7,now));
 assert.equal(result.body.taskRows[0].progress,80);
 assert.equal(result.body.taskRows[0].weeklyProgress,'Updated summary');
 assert.equal(result.body.taskRows[0].nextPlan,'Manual plan');
});
test('conflicting source changes retain manual content and expose both values',()=>{
 const c=company(),saved=assembleCompanyWeeklyReport(c,7,now);
 saved.body.taskRows[0].weeklyProgress='Manual summary';
 c.participants[0].tasks[0].weeklyReports[0].weeklySummary='New source summary';
 const result=mergeAssembledDraft(saved,assembleCompanyWeeklyReport(c,7,now));
 assert.equal(result.body.taskRows[0].weeklyProgress,'Manual summary');
 assert(result.source.syncConflicts.some(r=>r.taskId==='t0'&&r.field==='weeklyProgress'&&r.sourceValue==='New source summary'&&r.editedValue==='Manual summary'));
});
test('reassembly removes deleted source tasks and preserves report narratives',()=>{
 const c=company(),saved=assembleCompanyWeeklyReport(c,7,now);
 saved.body.weekSummary='Edited narrative';c.participants[0].tasks.pop();
 const result=mergeAssembledDraft(saved,assembleCompanyWeeklyReport(c,7,now));
 assert.equal(result.body.taskRows.length,8);assert.equal(result.body.weekSummary,'Edited narrative');
});

test('automatically compiled narratives refresh when task content changes',()=>{
 const c=company(),saved=assembleCompanyWeeklyReport(c,7,now);
 c.participants[0].tasks[0].weeklyReports[0].weeklySummary='New content for summary';
 const fresh=assembleCompanyWeeklyReport(c,7,now),result=mergeAssembledDraft(saved,fresh);
 assert.equal(result.body.weekSummary,fresh.body.weekSummary);
});
test('source freshness includes the company schedule and rejects duplicate rows',()=>{
 const {reportSourceIsCurrent}=require('../backend/src/weekly-report');
 const c=company(),saved=assembleCompanyWeeklyReport(c,7,now);
 c.schedule.endDate='2026-12-01';
 assert.equal(reportSourceIsCurrent(saved,assembleCompanyWeeklyReport(c,7,now)),false);
 const fresh=assembleCompanyWeeklyReport(c,7,now);const duplicate=structuredClone(fresh);
 duplicate.body.taskRows[0]=duplicate.body.taskRows[1];
 assert.equal(reportSourceIsCurrent(duplicate,fresh),false);
});
test('historical report synchronization uses the selected weekly snapshot',()=>{
 const c=company();c.participants[0].tasks[0].weeklyReports=[{weekNumber:6,progress:30,weeklySummary:'Week six',nextWeekPlan:'Old plan'}];
 const saved=assembleCompanyWeeklyReport(c,6,now);
 c.participants[0].tasks[0].weeklyReports[0].progress=40;
 const result=mergeAssembledDraft(saved,assembleCompanyWeeklyReport(c,6,now));
 assert.equal(result.body.taskRows[0].progress,40);
 assert.equal(result.body.taskRows[0].weeklyProgress,'Week six');
});
test('repeated refreshes preserve conflict notices until the edited value matches source',()=>{
 const c=company(),saved=assembleCompanyWeeklyReport(c,7,now);
 saved.body.taskRows[0].weeklyProgress='Manual';c.participants[0].tasks[0].weeklyReports[0].weeklySummary='New source';
 const fresh=assembleCompanyWeeklyReport(c,7,now);
 const once=mergeAssembledDraft(saved,fresh),twice=mergeAssembledDraft(once,fresh);
 assert.equal(twice.source.syncConflicts.length,1);
 twice.body.taskRows[0].weeklyProgress='New source';
 assert.equal(mergeAssembledDraft(twice,fresh).source.syncConflicts.length,0);
});

test('legacy snapshots refresh known task identity fields and preserve unknown date edits',()=>{
 const c=company(),saved=assembleCompanyWeeklyReport(c,7,now);delete saved.source.taskRows;
 saved.body.taskRows[0].periodStart='2026-09-09';
 c.participants[0].tasks[0].name='Renamed task';c.participants[0].name='New owner';
 const result=mergeAssembledDraft(saved,assembleCompanyWeeklyReport(c,7,now));
 assert.equal(result.body.taskRows[0].name,'Renamed task');
 assert.equal(result.body.taskRows[0].ownerName,'New owner');
 assert.equal(result.body.taskRows[0].periodStart,'2026-09-09');
});
