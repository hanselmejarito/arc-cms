const assert=require('node:assert/strict'),{randomUUID}=require('node:crypto'),{PrismaClient}=require('@prisma/client')
process.loadEnvFile('.env');for(const k of ['DATABASE_URL','DIRECT_URL']){const u=new URL(process.env[k]);if(!['localhost','127.0.0.1'].includes(u.hostname)||u.pathname!=='/arc_clinic')throw Error('Local database only')}
const db=new PrismaClient(),suffix=randomUUID(),upper=('USER-'+suffix).toUpperCase(),lower=('legacy-'+suffix).toLowerCase()
async function main(){try{try{await db.$transaction(async tx=>{
 for(const [email,role] of [[upper,'Nurse'],[lower,'Nurse']])await tx.user.create({data:{name:'Synthetic',email,passwordHash:'test',role,status:'Active'}})
 for(const [entered,expected] of [[upper.toLowerCase(),upper],[upper,upper],[lower.toUpperCase(),lower]]){const u=await tx.user.findFirst({where:{email:{equals:entered,mode:'insensitive'},status:'Active'}});assert.equal(u.email,expected)}
 await tx.$executeRawUnsafe('SAVEPOINT duplicate_check');let blocked=false;try{await tx.user.create({data:{name:'Synthetic',email:upper.toLowerCase(),passwordHash:'test',role:'Nurse',status:'Active'}})}catch{blocked=true;await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT duplicate_check')}assert.equal(blocked,true)
 console.log('Uppercase and existing lowercase identifiers resolve case-insensitively; duplicate casing blocked: PASS');throw Error('ROLLBACK_LOGIN_CASE')
 },{timeout:30000})}catch(e){if(e.message!=='ROLLBACK_LOGIN_CASE')throw e}assert.equal(await db.user.count({where:{email:{in:[upper,lower]}}}),0);console.log('Synthetic accounts rolled back: PASS')}finally{await db.$disconnect()}}
main().catch(e=>{console.error(e);process.exitCode=1})
