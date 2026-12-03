import { ApiRouter } from '../router.js'
import { requireAuth, type AuthedUser } from '../auth.js'
import { addDays, canPage, caseInfo, clinicDate } from '../clinical.js'
import { prisma } from '../prisma.js'
import type { Prisma } from '@prisma/client'

export const notificationsRouter = new ApiRouter()
notificationsRouter.use(requireAuth)
type Signal = { key:string; branch:string; category:string; title:string; detail:string; target:string; focus:string }
function visibleWhere(user:AuthedUser, branch:string): Prisma.AppNotificationWhereInput {
  const categories = [canPage(user.role,'schedule')?'followup':'',canPage(user.role,'alerts')?'stock':'',canPage(user.role,'referrals')?'referral':''].filter(Boolean)
  const allowedBranch = user.allBranches ? (branch && branch !== 'All branches' ? branch : undefined) : (user.branchName || '__no_branch__')
  return {userId:user.id, category:{in:categories}, ...(allowedBranch?{branch:allowedBranch}:{})}
}
async function collect(user:AuthedUser):Promise<Signal[]> {
  const signals:Signal[]=[]; const today=clinicDate(), max=addDays(today,7), expiryLimit=addDays(today,60)
  if(canPage(user.role,'schedule')){
    const encounters=await prisma.encounter.findMany({where:{past:false,rer:true,remark:{not:'Transferred'},...(user.allBranches?{}:{OR:[{branch:user.branchName||''},{transferredTo:user.branchName||''}]})}})
    const ids=[...new Set(encounters.flatMap(e=>[e.id,e.continuedFromEncounterId,e.receivingEncounterId]).filter((id):id is string=>!!id))]
    const doses=ids.length?await prisma.dose.findMany({where:{encounterId:{in:ids}}}):[]
    for(const e of encounters){const branch=e.transferredTo||e.branch;if(!user.allBranches&&branch!==user.branchName)continue;const info=caseInfo(e,doses,today);if(!info.next)continue;const {day,due}=info.next;const status=info.status==='Incomplete'||due<today?'missed':due===today?'due':'upcoming';if(status==='upcoming'&&due>max)continue;signals.push({key:`followup:${e.id}:${day}:${status}:${due}`,branch,category:'followup',title:status==='missed'?'Missed follow-up':status==='due'?'Follow-up due today':'Upcoming follow-up',detail:`Registry ${e.registry} · ${day} · ${due}`,target:'schedule',focus:status==='due'?'due-today':status})}
  }
  if(canPage(user.role,'alerts')){
    const lines=await prisma.inventoryLine.findMany({where:user.allBranches?{}:{branch:user.branchName||''}})
    for(const line of lines){if(line.expiry<today&&line.stock<=0)continue;const status=line.expiry<today?'expired':line.stock<=line.threshold?'low':line.expiry<expiryLimit?'expiry':'';if(!status)continue;signals.push({key:`stock:${line.id}:${status}`,branch:line.branch,category:'stock',title:status==='expired'?'Expired stock':status==='low'?'Low stock':'Stock nearing expiry',detail:`${line.item} · Batch ${line.batch} · ${line.stock} on hand · Exp ${line.expiry}`,target:'alerts',focus:''})}
  }
  if(canPage(user.role,'referrals')){
    const rows=await prisma.referral.findMany({where:{status:'Pending acceptance',...(user.allBranches?{}:{to:user.branchName||''})}})
    for(const row of rows)signals.push({key:`referral:${row.id}:pending`,branch:row.to,category:'referral',title:'Referral awaiting acceptance',detail:`Registry ${row.registry} · From ${row.from}`,target:'referrals',focus:''})
  }
  return signals
}
notificationsRouter.post('/notifications/sync',async(req,res)=>{
 const user=req.user!,signals=await collect(user),keys=signals.map(s=>s.key)
 await prisma.$transaction(async tx=>{
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'notification-sync:'+user.id}))`
  const existing=await tx.notificationSignal.findMany({where:{userId:user.id}}), active=new Map(existing.map(x=>[x.key,x.active]))
  const fresh=signals.filter(s=>active.get(s.key)!==true)
  if(fresh.length)await tx.appNotification.createMany({data:fresh.map(({key,...s})=>({...s,userId:user.id}))})
  const old=existing.filter(x=>x.active&&!keys.includes(x.key)).map(x=>x.id)
  if(old.length)await tx.notificationSignal.updateMany({where:{id:{in:old}},data:{active:false}})
  const newKeys=fresh.filter(s=>!active.has(s.key)).map(s=>s.key)
  if(newKeys.length)await tx.notificationSignal.createMany({data:newKeys.map(key=>({userId:user.id,key})),skipDuplicates:true})
  const reactivated=fresh.filter(s=>active.has(s.key)).map(s=>s.key)
  if(reactivated.length)await tx.notificationSignal.updateMany({where:{userId:user.id,key:{in:reactivated}},data:{active:true}})
 })
 const where=visibleWhere(user,String(req.body.branch||''))
 const [items,unreadItems,unread]=await Promise.all([prisma.appNotification.findMany({where,orderBy:[{createdAt:'desc'},{id:'desc'}],take:8}),prisma.appNotification.findMany({where:{...where,readAt:null},orderBy:[{createdAt:'desc'},{id:'desc'}],take:8}),prisma.appNotification.count({where:{...where,readAt:null}})])
 return res.json({items,unreadItems,unread})
})
notificationsRouter.get('/notifications',async(req,res)=>{
 const where:Prisma.AppNotificationWhereInput={...visibleWhere(req.user!,req.query.branch||''),...(req.query.filter==='unread'?{readAt:null}:{})},offset=Math.min(100000,Math.max(0,Number.parseInt(req.query.offset||'0',10)||0))
 const rows=await prisma.appNotification.findMany({where,orderBy:[{createdAt:'desc'},{id:'desc'}],skip:offset,take:31})
 return res.json({items:rows.slice(0,30),hasMore:rows.length>30})
})
notificationsRouter.post('/notifications/read',async(req,res)=>{
 const user=req.user!,where=visibleWhere(user,String(req.body.branch||'')),id=typeof req.body.id==='string'?req.body.id:''
 if(!id&&req.body.all!==true)return res.status(400).json({error:'Select a notification.'})
 await prisma.appNotification.updateMany({where:{...where,readAt:null,...(id?{id}:{})},data:{readAt:new Date()}})
 return res.json({ok:true})
})
