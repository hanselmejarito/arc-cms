const fs=require('fs'),ts=require('typescript'),assert=require('node:assert/strict'),{randomUUID}=require('crypto'),{PrismaClient}=require('@prisma/client'),{z}=require('zod')
process.loadEnvFile('.env');for(const k of ['DATABASE_URL','DIRECT_URL'])if(!['localhost','127.0.0.1'].includes(new URL(process.env[k]).hostname))throw Error('Local database only')
function load(file){const out={};new Function('require','exports','module',ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText)(require,out,{exports:out});return out}
const clinical=load('lib/clinical.ts'),billing=load('lib/billingPolicy.ts'),src=fs.readFileSync('lib/routes/clinical.ts','utf8'),db=new PrismaClient(),id='plan-test-'+randomUUID()
async function main(){try{try{await db.$transaction(async tx=>{
const proxy=new Proxy(tx,{get:(o,k)=>k==='$transaction'?async fn=>fn(tx):o[k]})
await tx.user.create({data:{id,name:'Test',email:id+'@example.invalid',passwordHash:'x',role:'Admin'}})
await tx.patient.create({data:{id,first:'Test',last:'Patient',name:'Test Patient',birthday:'1990-01-01',sex:'Male',branch:'Guimba'}})
await tx.encounter.create({data:{id,registry:id,patientId:id,branch:'Guimba',date:'2026-11-01',rer:true,billing:'Walk-in',category:'II',pepEligible:true,regimen:'ID',brand:'Bioshoot',vaccine:'PVRV',wound:[],history:{},tt:{},erig:{},progress:{}}})
for(const [day,date] of [['D0','2026-11-01'],['D3','2026-11-04']])await tx.dose.create({data:{id:id+'-'+day,encounterId:id,day,date,branch:'Guimba',vaccinator:'Test'}})
await tx.payment.create({data:{id:id+'-bill',encounterId:id,registry:id,patient:'Test Patient',branch:'Guimba',date:'2026-11-08',service:'Anti-rabies vaccine',classification:'Walk-in',amount:750,status:'Pending',followUpDay:'D7',txn:id+'-txn'}})
const handlers={},register=(method)=>(path,_guard,handler)=>handlers[method+' '+path]=handler,deps={clinicalRouter:{get:register('GET'),post:register('POST'),delete:register('DELETE')},requirePage:()=>()=>{},z,realDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),clinicDate:()=> '2026-11-28',prisma:proxy,inScopeEncounter:()=>true,servicingBranch:e=>e.branch,protocolOf:clinical.protocolOf,isBoosterVaccineLine:billing.isBoosterVaccineLine,doseClient:x=>x,paymentClient:x=>x}
const start=src.indexOf("clinicalRouter.get('/encounters/:id/external-dose-plans'"),end=src.indexOf("clinicalRouter.patch('/encounters/:id/external-dose/:day'",start)
new Function(...Object.keys(deps),ts.transpileModule(src.slice(start,end),{compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.None}}).outputText)(...Object.values(deps))
async function call(key,body={}){const r={statusCode:200,status(n){this.statusCode=n;return this},json(b){this.body=b;return this}};await handlers[key]({params:{id,day:'D7'},body,user:{id,name:'Test',role:'Admin'},userAgent:'test'},r);return r}
const schedule=await call('POST /encounters/:id/external-dose-plans/:day',{date:'2026-12-03',facility:'Manila — clinic unknown',remarks:''});assert.equal(schedule.statusCode,200)
assert.equal(await tx.dose.count({where:{encounterId:id}}),2);assert.equal(await tx.payment.count({where:{encounterId:id,status:'Pending'}}),1)
let plans=await call('GET /encounters/:id/external-dose-plans');assert.equal(plans.body.length,1);assert.equal(plans.body[0].facility,'Manila — clinic unknown')
const future=await call('POST /encounters/:id/external-dose',{day:'D7',date:'2026-12-03',facility:'Manila',remarks:''});assert.equal(future.statusCode,400)
const given=await call('POST /encounters/:id/external-dose',{day:'D7',date:'2026-11-28',facility:'Manila',remarks:''});assert.equal(given.statusCode,200)
plans=await call('GET /encounters/:id/external-dose-plans');assert.equal(plans.body.length,0);assert.equal(await tx.dose.count({where:{encounterId:id}}),3)
console.log('Schedule remains separate; future given blocked; confirmation removes plan: PASS');throw Error('ROLLBACK_PLAN_TEST')
},{timeout:30000})}catch(e){if(e.message!=='ROLLBACK_PLAN_TEST')throw e}assert.equal(await db.patient.count({where:{id}}),0);console.log('Synthetic records rolled back: PASS')}finally{await db.$disconnect()}}
main().catch(e=>{console.error(e);process.exitCode=1})
