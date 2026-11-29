const fs=require('fs'),ts=require('typescript'),assert=require('node:assert/strict'),{randomUUID}=require('crypto'),{PrismaClient}=require('@prisma/client'),{z}=require('zod')
process.loadEnvFile('.env')
for(const key of ['DATABASE_URL','DIRECT_URL'])if(!['localhost','127.0.0.1','[::1]'].includes(new URL(process.env[key]).hostname))throw Error('Local database only')
function load(file,deps={}){const out={};new Function('require','exports','module',ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText)(n=>n in deps?deps[n]:require(n),out,{exports:out});return out}
const clinical=load('lib/clinical.ts'),billing=load('lib/billingPolicy.ts'),src=fs.readFileSync('lib/routes/clinical.ts','utf8'),begin=src.indexOf("clinicalRouter.post('/encounters/:id/external-dose'"),end=src.indexOf("clinicalRouter.post('/encounters/:id/followup-payment'",begin),db=new PrismaClient(),tag='external-test-'+randomUUID()
async function main(){try{try{await db.$transaction(async tx=>{
 const proxy=new Proxy(tx,{get:(obj,key)=>key==='$transaction'?async fn=>{await tx.$executeRawUnsafe('SAVEPOINT external_route');try{const value=await fn(tx);await tx.$executeRawUnsafe('RELEASE SAVEPOINT external_route');return value}catch(e){await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT external_route');await tx.$executeRawUnsafe('RELEASE SAVEPOINT external_route');throw e}}:obj[key]})
 await tx.user.create({data:{id:tag,name:'Synthetic',email:tag+'@example.invalid',passwordHash:'x',role:'Admin'}})
 await tx.patient.create({data:{id:tag,first:'Synthetic',last:'Patient',name:'Synthetic Patient',birthday:'1990-01-01',sex:'Male',branch:'Guimba'}})
 await tx.encounter.create({data:{id:tag,registry:tag,patientId:tag,branch:'Guimba',date:'2026-11-28',rer:true,billing:'Walk-in',category:'II',pepEligible:true,regimen:'ID',brand:'Bioshoot',vaccine:'PVRV',wound:[],history:{},tt:{},erig:{},progress:{}}})
 await tx.payment.create({data:{id:tag+'-bill',encounterId:tag,registry:tag,patient:'Synthetic Patient',branch:'Guimba',date:'2026-11-28',service:'Anti-rabies vaccine',classification:'Walk-in',amount:750,status:'Pending',followUpDay:'D0',txn:tag+'-txn'}})
 const handlers={},deps={clinicalRouter:{post:(p,_g,h)=>handlers[p]=h,patch:(p,_g,h)=>handlers[p]=h},requirePage:()=>()=>{},z,realDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),clinicDate:()=> '2026-11-28',prisma:proxy,inScopeEncounter:()=>true,servicingBranch:e=>e.branch,protocolOf:clinical.protocolOf,caseInfo:clinical.caseInfo,isBoosterVaccineLine:billing.isBoosterVaccineLine,doseClient:x=>x,paymentClient:x=>x}
 new Function(...Object.keys(deps),ts.transpileModule(src.slice(begin,end),{compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.None}}).outputText)(...Object.values(deps))
 async function call(day,date,facility='Manila clinic',id=tag){const res={statusCode:200,status(n){this.statusCode=n;return this},json(body){this.body=body;return this}};await handlers['/encounters/:id/external-dose']({params:{id},body:{day,date,facility,remarks:'phone call'},user:{id:tag,name:'Synthetic',role:'Admin',allBranches:true},userAgent:'test'},res);return res}
 const movementsBefore=await tx.movement.count(),d0=await call('D0','2026-11-01');assert.equal(d0.statusCode,200);assert.equal(d0.body.dose.externalSource,'Patient-reported');assert.equal(d0.body.removedPaymentIds.length,1);assert.equal(await tx.payment.count({where:{encounterId:tag}}),0)
 const billStart=src.indexOf('function openBillLines('),billEnd=src.indexOf("clinicalRouter.patch('/encounters/:id'",billStart)
 const billDeps={boosterServiceForBrand:billing.boosterServiceForBrand,isBoosterVaccineLine:billing.isBoosterVaccineLine,PHILHEALTH_CATEGORY_III_PACKAGE:[],prisma:proxy,issueTxn:async()=>tag+'-txn',nextPrefixedId:async()=>tag+'-new'}
 const syncBill=new Function(...Object.keys(billDeps),ts.transpileModule(src.slice(billStart,billEnd),{compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.None}}).outputText+';return syncOpenBill')(...Object.values(billDeps))
 const persisted=await tx.encounter.findUniqueOrThrow({where:{id:tag}});await syncBill(tx,persisted,persisted,'Synthetic Patient');assert.equal(await tx.payment.count({where:{encounterId:tag}}),0,'RER bill repair must not recreate an external Day 0 vaccine charge')
 assert.equal((await call('D0','2026-11-01')).statusCode,409)
 assert.equal((await call('D7','2026-11-08')).statusCode,409)
 assert.equal((await call('D3','2026-11-04')).statusCode,200)
 assert.equal((await call('D7','2026-11-08')).statusCode,200)
 const doses=await tx.dose.findMany({where:{encounterId:tag}}),enc=await tx.encounter.findUniqueOrThrow({where:{id:tag}});assert.equal(clinical.caseInfo(enc,doses,'2026-11-28').status,'Complete')
 assert.equal(await tx.payment.count({where:{encounterId:tag}}),0);assert.equal(await tx.movement.count(),movementsBefore)
 const correctionRes={statusCode:200,status(n){this.statusCode=n;return this},json(body){this.body=body;return this}}
 await handlers['/encounters/:id/external-dose/:day']({params:{id:tag,day:'D7'},body:{date:'2026-11-09',facility:'Corrected Manila clinic',remarks:'Confirmed by patient',reason:'Corrected facility and date'},user:{id:tag,name:'Synthetic',role:'Admin',allBranches:true},userAgent:'test'},correctionRes)
 assert.equal(correctionRes.statusCode,200);assert.equal(correctionRes.body.externalFacility,'Corrected Manila clinic');assert.equal(correctionRes.body.date,'2026-11-09')
 assert.equal(await tx.auditLog.count({where:{record:tag+' · D7',action:'External dose corrected'}}),1)
 assert.equal(await tx.movement.count(),movementsBefore)
 const nurseRes={statusCode:200,status(n){this.statusCode=n;return this},json(body){this.body=body;return this}}
 await handlers['/encounters/:id/external-dose/:day']({params:{id:tag,day:'D7'},body:{date:'2026-11-10',facility:'Manila',remarks:'',reason:'Correction'},user:{id:tag,name:'Synthetic',role:'Nurse',allBranches:true},userAgent:'test'},nurseRes);assert.equal(nurseRes.statusCode,200)
 const otherRes={statusCode:200,status(n){this.statusCode=n;return this},json(body){this.body=body;return this}}
 await handlers['/encounters/:id/external-dose/:day']({params:{id:tag,day:'D7'},body:{date:'2026-11-10',facility:'Manila',remarks:'',reason:'Correction'},user:{id:tag,name:'Synthetic',role:'Secretary',allBranches:true},userAgent:'test'},otherRes);assert.equal(otherRes.statusCode,403)
 const id2=tag+'-local-day0'
 await tx.encounter.create({data:{id:id2,registry:id2,patientId:tag,branch:'Guimba',date:'2026-11-01',rer:true,billing:'Walk-in',category:'II',pepEligible:true,regimen:'ID',brand:'Bioshoot',vaccine:'PVRV',wound:[],history:{},tt:{},erig:{},progress:{}}})
 await tx.dose.create({data:{id:id2+'-D0',encounterId:id2,day:'D0',date:'2026-11-01',vaccinator:'Synthetic',branch:'Guimba'}})
 await tx.payment.create({data:{id:id2+'-paid',encounterId:id2,registry:id2,patient:'Synthetic Patient',branch:'Guimba',date:'2026-11-01',service:'Anti-rabies vaccine',classification:'Walk-in',amount:750,status:'Paid',followUpDay:'D0',txn:id2+'-txn'}})
 await tx.payment.create({data:{id:id2+'-pending',encounterId:id2,registry:id2,patient:'Synthetic Patient',branch:'Guimba',date:'2026-11-04',service:'Anti-rabies vaccine',classification:'Walk-in',amount:750,status:'Pending',followUpDay:'D3',txn:id2+'-txn3'}})
 assert.equal((await call('D3','2026-11-04','Manila',id2)).statusCode,200)
 assert.equal(await tx.payment.count({where:{encounterId:id2,status:'Pending'}}),0);assert.equal(await tx.payment.count({where:{encounterId:id2,status:'Paid'}}),1)
 assert.equal((await call('D7','2026-11-08','Manila',id2)).statusCode,200)
 const secondDoses=await tx.dose.findMany({where:{encounterId:id2}}),secondEnc=await tx.encounter.findUniqueOrThrow({where:{id:id2}});assert.equal(clinical.caseInfo(secondEnc,secondDoses,'2026-11-28').status,'Complete')
 assert.equal(await tx.movement.count(),movementsBefore)
 const id3=tag+'-completed-local'
 await tx.encounter.create({data:{id:id3,registry:id3,patientId:tag,branch:'Guimba',date:'2026-11-01',rer:true,billing:'Walk-in',category:'II',pepEligible:true,regimen:'ID',brand:'Bioshoot',vaccine:'PVRV',wound:[],history:{},tt:{},erig:{},progress:{}}})
 for(const [day,date] of [['D0','2026-11-01'],['D3','2026-11-04'],['D7','2026-11-08']])await tx.dose.create({data:{id:id3+'-'+day,encounterId:id3,day,date,time:'09:00',dose:'1 vial IM',side:'L',animalStatus:'Alive',vaccinator:'Synthetic Nurse',branch:'Guimba'}})
 const patchStart=src.indexOf("clinicalRouter.patch('/encounters/:id/doses/:day'"),patchEnd=src.indexOf('\ntype AutoDay0Extras',patchStart);let dosePatch
 const patchDeps={FOUR_SITE_ID:'0.1 mL × 4 sites ID',clinicalRouter:{patch:(_path,_guard,handler)=>{dosePatch=handler}},requirePage:()=>()=>{},doseSchema:{omit:()=>({safeParse:body=>({success:true,data:body})})},z,prisma:proxy,inScopeEncounter:()=>true,servicingBranch:e=>e.branch,validDoseSideCorrection:()=>true,caseInfo:clinical.caseInfo,resolveVaccinator:async()=>({name:'Synthetic Nurse'}),doseUses:()=>1,doseClient:x=>x,clinicDate:()=> '2026-11-28'}
 new Function(...Object.keys(patchDeps),ts.transpileModule(src.slice(patchStart,patchEnd),{compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.None}}).outputText)(...Object.values(patchDeps))
 async function patchDose(role,reason){const r={statusCode:200,status(n){this.statusCode=n;return this},json(body){this.body=body;return this}};await dosePatch({params:{id:id3,day:'D7'},body:{date:'2026-11-08',time:'09:30',dose:'1 vial IM',side:'L',animalStatus:'Alive',vaccinator:'Synthetic Nurse',batch:'',...(reason?{reason}:{})},user:{id:tag,name:'Synthetic',role,allBranches:true},userAgent:'test'},r);return r}
 assert.equal((await patchDose('Nurse','')).statusCode,400);assert.equal((await patchDose('Secretary','Correction')).statusCode,403)
 assert.equal((await patchDose('Nurse','Time correction')).statusCode,200)
 assert.equal(await tx.auditLog.count({where:{record:id3,action:'Corrected D7'}}),1)
 const res={statusCode:200,status(n){this.statusCode=n;return this},json(body){this.body=body;return this}}
 await handlers['/encounters/:id/external-dose/:day']({params:{id:tag,day:'D0'},body:{date:'2026-11-02',facility:'Manila',remarks:'',reason:'Correction'},user:{id:tag,name:'Synthetic',role:'Admin',allBranches:true},userAgent:'test'},res);assert.equal(res.statusCode,409)
 console.log('External Day 0/3/7, completion, no charge/stock, duplicate, ordering and Day 0 lock: PASS')
 throw Error('ROLLBACK_EXTERNAL_TEST')
 },{timeout:30000})}catch(e){if(e.message!=='ROLLBACK_EXTERNAL_TEST')throw e}assert.equal(await db.patient.count({where:{id:tag}}),0);console.log('Synthetic records rolled back: PASS')}finally{await db.$disconnect()}}
main().catch(e=>{console.error(e);process.exitCode=1})
