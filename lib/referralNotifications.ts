import type { Prisma } from '@prisma/client'
import { ALL_BRANCH_ROLES, canPage, clinicDate } from './clinical.js'
import { dutyAccessBranch } from './dutyAccess.js'

export async function recordReferralNotification(tx: Prisma.TransactionClient, ref: { id: string; registry: string; from: string; to: string }, event: 'sent' | 'accepted') {
  const branch = event === 'sent' ? ref.to : ref.from
  const users = await tx.user.findMany({ where: { status: 'Active' }, select: { id: true, role: true, branchName: true, employeeId: true } })
  const eligible = users.filter(user => canPage(user.role, 'referrals'))
  const duties = process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? await tx.attendance.findMany({
    where: { userId: { in: eligible.filter(user => user.employeeId && !ALL_BRANCH_ROLES.includes(user.role)).map(user => user.id) }, date: clinicDate(), OR: [{ clockIn: { not: '' }, clockOut: '' }, { nightClockIn: { not: '' }, nightClockOut: '' }] },
    orderBy: { date: 'desc' }
  }) : []
  const recipients = eligible.filter(user => {
    if (ALL_BRANCH_ROLES.includes(user.role)) return true
    const open = duties.filter(duty => duty.userId === user.id)
    const effective = open.length > 1 || open.some(duty => duty.date !== clinicDate()) ? null : dutyAccessBranch(user.branchName, open[0] || null)
    return effective === branch
  })
  if (!recipients.length) return
  await tx.appNotification.createMany({ data: recipients.map(user => ({
    userId: user.id, branch, category: 'referral', target: 'referrals', focus: `referral:${ref.id}`,
    title: event === 'sent' ? 'New referral awaiting acceptance' : 'Referral accepted',
    detail: event === 'sent' ? `Registry ${ref.registry} · From ${ref.from} to ${ref.to}` : `Registry ${ref.registry} · Accepted by ${ref.to}`
  })) })
}
