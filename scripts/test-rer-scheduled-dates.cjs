const fs=require('node:fs'),ts=require('typescript'),assert=require('node:assert/strict')
function load(file,deps={}){const js=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;const out={};new Function('exports','require',js)(out,n=>deps[n]||require(n));return out}
const data=load('src/data.js',{'./complaintRegions.js':load('src/complaintRegions.js'), './timeFormat':load('src/timeFormat.js'),'../lib/shiftPreview':load('lib/shiftPreview.ts')})
const doses=[{encounterId:'E',day:'D0',date:'2026-11-26',branch:'Talugtug'},{encounterId:'R',day:'D3',date:'2026-11-28',branch:'Guimba'},{encounterId:'R',day:'D7',date:'2026-11-28',branch:'Guimba'}]
const e={id:'E',receivingEncounterId:'R',patientId:'P',registry:'A',date:'2026-11-26',rer:true,category:'III',pepEligible:true,regimen:'ID',branch:'Talugtug',erig:{},wound:[]}
const row=data.registryRows([e],doses,[{id:'P',name:'Test',birthday:'1990-01-01',sex:'Male'}])[0]
assert.equal(row.d0,'2026-11-26');assert.equal(row.d3,'2026-11-29');assert.equal(row.d7,'2026-12-03');assert.equal(row.d28,'');assert.equal(row.doseBranches.d3,'Guimba');assert.equal(doses[1].date,'2026-11-28')
assert.equal(data.recordedDoseScheduledDate('D7',[doses[2]],data.addDays),'')
assert.equal(data.recordedDoseScheduledDate('D28',[doses[0],{day:'D21',date:'2026-12-15'}],data.addDays),'2026-12-24')
console.log('Scheduled dates for recorded doses, missing Day 0, referral and actual-date preservation: PASS')
