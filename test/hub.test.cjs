const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {scopeDashboard}=require('../backend/src/access');
const {getConsultingWeek}=require('../public/js/weekly-report-state');
function withCurrentReports(data) {
 for (const c of data.companies) for (const p of c.participants) for (const t of p.tasks) t.weeklyReports=[{...t,weekNumber:getConsultingWeek(c.schedule?.startDate)}];
 return data;
}
const actor={role:'participant',companyId:'c1',participantId:'p1',name:'Owner',email:'own@example.com'};
const fixture=()=>withCurrentReports({companies:[{id:'c1',name:'Own company',schedule:{startDate:'2026-10-01',endDate:'2026-12-31'},pmo:{members:[{name:'PMO',email:'pmo@example.com'}]},notices:[{id:'n1',title:'Company notice',content:'Notice body'}],participants:[{id:'p1',name:'Owner',email:'own@example.com',dept:'One',tasks:[{id:'t1',name:'Own task',progress:20,weeklySummary:'Own report'}]},{id:'p2',name:'Peer',email:'peer@example.com',dept:'Two',instructorMemo:'Private memo',tasks:[{id:'t2',name:'Peer task',progress:70,difficulty:'상',startDate:'2026-10-01',endDate:'2026-12-31',reportCompleted:true,instructorFeedback:'Private feedback',weeklySummary:'Private report',members:[{email:'private@example.com'}]}]}]},{id:'c2',name:'Other company',participants:[]}]});
test('participant hub includes full company summaries while personal data stays own-only',()=>{
 const scoped=scopeDashboard(actor,fixture());assert.deepEqual(scoped.companies[0].participants.map(p=>p.id),['p1']);
 assert.deepEqual(scoped.hubCompanies.map(c=>c.id),['c1']);const hub=scoped.hubCompanies[0];assert.equal(hub.notices[0].content,'Notice body');assert.equal(hub.pmo.members.length,1);assert.equal(hub.participants.length,2);
 const peer=hub.participants.find(p=>p.id==='p2');assert.equal(peer.instructorMemo,undefined);assert.equal(peer.tasks[0].progress,70);assert.equal(peer.tasks[0].hasInstructorFeedback,true);
 for(const key of ['weeklySummary','weeklyDetail','weeklyIssues','nextWeekPlan','instructorFeedback','members','weeklyReports'])assert.equal(peer.tasks[0][key],undefined,key);
});
function ui(){
 const listeners={},elements={app:{innerHTML:''},toast:{appendChild:()=>{}}},storage={getItem:()=>null,setItem:()=>{},removeItem:()=>{}};
 const ctx=vm.createContext({console,Date,setTimeout:()=>0,clearTimeout:()=>{},API:{setToken:()=>{}},localStorage:storage,sessionStorage:storage,window:{alert:()=>{},confirm:()=>true},document:{getElementById:id=>elements[id]||null,addEventListener:(n,fn)=>listeners[n]=fn,querySelector:()=>null,querySelectorAll:()=>[]}});
 vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../public/js/task-access.js'),'utf8'),ctx);
 vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../public/js/weekly-report-state.js'),'utf8'),ctx);
vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../public/js/utils.js'),'utf8'),ctx);
 vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../public/js/app.js'),'utf8').replace(/  bootstrap\(\);\s*\}\)\(\);\s*$/,'globalThis.audit={state,applyDashboardData,renderCompanyHub,renderPersonalDashboard,viewTaskReport,taskReportPatch,upsertTaskWeekSnapshot};})();'),ctx);
 const a=ctx.audit;a.applyDashboardData(scopeDashboard(actor,fixture()));Object.assign(a.state,{loading:false,auth:actor,view:'company',selectedCompanyId:'c1',selectedParticipantId:'p1'});
 return {a,ctx,click:dataset=>listeners.click({target:{closest:s=>s==='[data-action]'?{dataset}:null}})};
}

test('UI and progress snapshot use only selected-week content, keeping old feedback in history',()=>{
 const {a}=ui();const c=a.state.companies[0],task=c.participants[0].tasks[0];
 const current=getConsultingWeek(c.schedule.startDate);
 task.instructorFeedback='Old feedback';task.reportCompleted=true;
 task.weeklyReports=[{weekNumber:current-1,progress:10,weeklySummary:'Old report',instructorFeedback:'Old feedback',reportCompleted:true}];
 const view=a.viewTaskReport(task,c);
 assert.equal(view.weeklySummary,'');assert.equal(view.instructorFeedback,'');assert.equal(view.reportCompleted,false);
 assert.equal(view.progress,20);
 a.upsertTaskWeekSnapshot(task,current,a.taskReportPatch(task));
 assert.equal(task.weeklyReports[1].instructorFeedback,'');assert.equal(task.weeklyReports[1].reportCompleted,false);
 a.state.selectedWeek=current-1;
 assert.equal(a.viewTaskReport(task,c).instructorFeedback,'Old feedback');
});
test('hub shows peer progress but only own detail navigates to the personal dashboard',async()=>{
 const {a,click}=ui();
 a.state.companySection='ops';const opsHtml=a.renderCompanyHub();assert(opsHtml.includes('Company notice'));assert(!opsHtml.includes('Peer task'));
 a.state.companySection='tasks';const html=a.renderCompanyHub();assert(html.includes('Peer task'));assert(!html.includes('Company notice'));assert(html.includes('70%'));assert(html.includes('강사 피드백 작성'));
 assert(html.includes('data-action="view-person" data-company="c1" data-participant="p1"'));assert(!html.includes('data-action="view-person" data-company="c1" data-participant="p2"'));
 await click({action:'view-person',company:'c1',participant:'p2',task:'t2'});assert.equal(a.state.view,'company');
 await click({action:'view-person',company:'c1',participant:'p1',task:'t1'});assert.equal(a.state.view,'personal');assert.equal(a.state.personalSection,'tasks');assert.equal(a.state.selectedParticipantId,'p1');assert.equal(a.state.selectedTaskId,'t1');assert(!a.renderPersonalDashboard().includes('Peer task'));
});
test('viewing hub summaries cannot add peer changes to a personal save',()=>{
 const {a,ctx}=ui();a.renderCompanyHub();a.state.companies[0].participants[0].tasks[0].name='Edited own task';const changes=vm.runInContext('buildDashboardChanges(audit.state.baseline,audit.state.companies)',ctx);assert.deepEqual(Array.from(changes.tasks.updated,t=>t.id),['t1']);
});

test('completed tasks show completion and are excluded from weekly report writing choices',()=>{
 const {a}=ui();const tasks=a.state.companies[0].participants[0].tasks;
 tasks[0].progress=100;tasks[0].reportCompleted=false;
 tasks.push({id:'active',name:'Active task',progress:99});
 a.state.selectedTaskId=null;
 a.state.personalSection='tasks';
 const tasksHtml=a.renderPersonalDashboard();
 assert.equal(a.state.selectedTaskId,'active');
 assert.match(tasksHtml,/task-status-badge">완료<\/span>/);
 assert.match(tasksHtml,/완료 · 보고 조회/);
 a.state.personalSection='report';
 const reportHtml=a.renderPersonalDashboard();
 const options=reportHtml.match(/<select id="report-task"[^>]*>([\s\S]*?)<\/select>/)[1];
 assert(!options.includes('value="t1"'));assert(options.includes('value="active"'));
});

test('completed task reports remain readable and progress can reopen report writing',()=>{
 const {a}=ui();const task=a.state.companies[0].participants[0].tasks[0];
 task.progress=100;a.state.selectedTaskId=task.id;a.state.personalSection='report';
 let html=a.renderPersonalDashboard();
 assert(html.includes('Own report'));assert(html.includes('주간보고 작성 대상에서 제외'));
 assert(!html.includes('data-action="save-personal"'));
 assert.match(html,/<textarea id="weekly-summary"[^>]*readonly/);
 assert(!html.match(/<input id="report-progress"[^>]*>/)[0].includes('disabled'));
 task.progress=99;html=a.renderPersonalDashboard();
 assert(html.includes('data-action="save-personal"'));
 assert(!html.match(/<textarea id="weekly-summary"[^>]*>/)[0].includes('readonly'));
});

test('past reports use historical progress and keep completed tasks in historical choices',()=>{
 const {a,ctx}=ui();const company=a.state.companies[0],task=company.participants[0].tasks[0];
 company.schedule={startDate:'2026-01-01',endDate:'2026-12-31'};
 task.progress=100;task.weeklyReports=[{weekNumber:1,progress:30,weeklySummary:'Historical report'}];
 a.state.selectedWeek=1;
 a.state.personalSection='tasks';
 const tasksHtml=a.renderPersonalDashboard();
 assert(!tasksHtml.match(/task-status-badge">([^<]*)/)[1].includes('완료'));
 a.state.personalSection='report';
 const reportHtml=a.renderPersonalDashboard();
 assert(reportHtml.includes('Historical report'));
 assert(reportHtml.match(/<select id="report-task"[^>]*>([\s\S]*?)<\/select>/)[1].includes('value="t1"'));
 assert.equal(ctx.isTaskCompleted({progress:'100'}),true);
 assert.equal(ctx.isTaskCompleted({progress:99}),false);
});

test('completed tasks need no weekly report even without a schedule',()=>{
 const {ctx}=ui();const task={progress:100,reportCompleted:false};
 assert.equal(ctx.taskScheduleStatus(task,{}).label,'완료');
 const company={participants:[{id:'p',tasks:[task]}]};
 assert(!ctx.collectOpsChecks(company).some(row=>row.code==='missing-report'));
 task.progress=99;
 assert(ctx.collectOpsChecks(company).some(row=>row.code==='missing-report'));
});
