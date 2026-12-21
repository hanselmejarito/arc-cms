const fs=require('fs'),ts=require('typescript'),assert=require('node:assert/strict')
function load(file,deps={}){const o={};new Function('require','exports','module',ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText)(n=>n in deps?deps[n]:require(n),o,{exports:o});return o}
const groups=load('src/exposureCaseGroups.js'),data=load('src/data.js',{'./complaintRegions.js':load('src/complaintRegions.js'), './timeFormat':load('src/timeFormat.js'),'../lib/shiftPreview':load('lib/shiftPreview.ts')})
const base={patientId:'P',date:'2026-11-27',rer:true,branch:'Talugtug',category:'II',pepEligible:true,regimen:'ID',preExp:false,booster:false}
const a={...base,id:'A',receivingEncounterId:'B'},b={...base,id:'B',branch:'Guimba',continuedFromEncounterId:'A',receivingEncounterId:'C',date:'2026-12-01'},c={...base,id:'C',branch:'Cabanatuan',continuedFromEncounterId:'B',date:'2026-12-02'}
const independent={...base,id:'NEW',date:'2026-12-03'}
const out=groups.consolidatedExposureCases([a,b,c,independent]);assert.equal(out.length,2);const original=out.find(x=>x.id==='A');assert.deepEqual([...original.reportDoseEncounterIds].sort(),['A','B','C']);assert.equal(original.branch,'Talugtug');assert.equal(original.date,'2026-11-27')
const doses=[{encounterId:'A',day:'D0',date:'2026-11-27'},{encounterId:'B',day:'D3',date:'2026-11-30'},{encounterId:'C',day:'D7',date:'2026-12-04'}]
const normalized=doses.filter(d=>original.reportDoseEncounterIds.includes(d.encounterId)).map(d=>({...d,encounterId:original.id}));assert.equal(data.caseInfo(original,normalized,'2026-12-04').status,'Complete')
assert.equal(out.filter(e=>e.branch==='Guimba').length,0);assert.equal(out.filter(e=>e.branch==='Talugtug').length,2)
assert.deepEqual(groups.consolidatedExposureCases([b]),[])
const scoped=groups.consolidatedExposureCases([{...a,reportDoseEncounterIds:['A','B','C']}]);assert.deepEqual(scoped[0].reportDoseEncounterIds,['A','B','C'])
assert.equal(groups.consolidatedExposureCases([a,{...b,patientId:'OTHER'}]).length,1,'An unverified receiving record is excluded, never merged with another patient')
assert.equal(groups.consolidatedExposureCases([a,b,c]).filter(e=>e.date>='2026-12-01').length,0,'Cross-period referral uses original admission date')

const report=fs.readFileSync('src/screens/Reports.jsx','utf8'),decl=report.slice(report.indexOf('function aggregate('),report.indexOf('\nexport function DOHPage'))
const cols=['male','female','lt15','ge15','c1','c2','c2n','c2b','c2p','x2b','x2p','c3','c3n','c3b','c3p','x3b','x3h','x3e','dog','cat','oth','stray','pet','unk']
const aggregate=new Function('cols','ageFrom','caseInfo','under15','pct',decl+';return aggregate')(cols,data.ageFrom,data.caseInfo,data.under15,(n,d)=>d?(100*n/d).toFixed(2):'0')
const summary=aggregate([scoped[0]],()=>({birthday:'1990-01-01',sex:'Male'}),doses)
assert.equal(summary.catT,1);assert.equal(summary.x2p,1,'Completion must include doses from all accepted referral links')
const deceased=groups.consolidatedExposureCases([{...a,reportDoseEncounterIds:['A','B','C'],reportDied:true}])[0]
assert.equal(aggregate([deceased],()=>({birthday:'1990-01-01',sex:'Male'}),doses).x2p,0,'A deceased outcome in a linked receiving record must not be marked complete')

console.log('Referral exposure deduplication, origin attribution, completion and period: PASS')
