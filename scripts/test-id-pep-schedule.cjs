const fs=require('fs'),ts=require('typescript'),assert=require('node:assert/strict')
function load(file,deps={}){const js=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;const exports={};new Function('require','exports','module',js)(n=>n in deps?deps[n]:require(n),exports,{exports});return exports}
const shifts=load('lib/shiftPreview.ts'),time=load('src/timeFormat.js')
const client=load('src/data.js',{'../lib/shiftPreview':shifts,'./complaintRegions.js':load('src/complaintRegions.js'), './timeFormat':time}),server=load('lib/clinical.ts')
const e={id:'E',date:'2026-11-27',seriesStartDate:'2026-11-27',rer:true,died:false,preExp:false,booster:false,category:'III',pepEligible:true,regimen:'ID',animalStatus:'Dead',day14Workflow:'legacy'}
const d=(day,date)=>({encounterId:'E',day,date})
for(const system of [client,server]){
 const d0=[d('D0','2026-11-28')],d3=[...d0,d('D3','2026-12-10')],d7=[...d3,d('D7','2027-01-05')]
 assert.deepEqual(system.protocolOf(e,d0).days.map(x=>x[0]),['D0','D3','D7','D28'])
 assert.equal(system.scheduleDates(e,d3).D3.due,'2026-12-01');assert.equal(system.scheduleDates(e,d3).D7.due,'2026-12-05');assert.equal(system.scheduleDates(e,d3).D28.due,'2026-12-26')
 assert.equal(system.caseInfo(e,d0,'2026-12-26').status,'Ongoing');assert.equal(system.caseInfo(e,d0,'2026-12-27').status,'Incomplete')
 assert.equal(system.caseInfo(e,d3,'2026-12-27').status,'Incomplete');assert.equal(system.caseInfo(e,d7,'2027-01-05').status,'Complete')
 assert.equal(system.caseInfo(e,[...d7,d('D28','2027-01-06')],'2027-01-06').status,'Complete')
 assert.equal(system.caseInfo(e,[...d7,d('D14','2026-12-12')],'2027-01-06').status,'Complete')
 const corrected=[d('D0','2026-11-29')];assert.equal(system.scheduleDates(e,corrected).D3.due,'2026-12-02')
 const im={...e,regimen:'IM'};assert(system.protocolOf(im,d0).days.some(x=>x[0]==='D14'));assert.equal(system.caseInfo(im,d7,'2027-01-05').status,'Incomplete')
 const booster={...e,booster:true};assert.equal(system.caseInfo(booster,d3,'2026-12-10').status,'Complete')
}
console.log('ID PEP fixed schedule, Day 28 boundary, completion, historical doses and IM/booster regression: PASS')
