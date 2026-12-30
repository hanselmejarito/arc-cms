import { randomUUID } from 'node:crypto'
import { ApiRouter } from '../router.js'
import { z } from 'zod'
import type { Prisma, AuditLog, ContributionOverride, Employee, FinanceEntry, InventoryLine, LedgerRow, Movement, OvertimeRequest, PayrollInput, ReceivedRow, Refund, User } from '@prisma/client'
import { prisma } from '../prisma.js'
import { audit } from '../audit.js'
import { canAccessBranch, hashPassword, requireAny, requireAuth, requirePage, type AuthedUser } from '../auth.js'
import { ALL_BRANCH_ROLES, canPage, clinicDate, clinicTime, refundEligible, refundRemaining } from '../clinical.js'
import { nextId } from '../ids.js'
import { issueRefundReference } from '../registry.js'
import { catchUpBranch, closeShiftOnce } from '../shiftClose.js'
import { readSignature } from '../signatureInput.js'
import { nursesByDuty } from '../nurseDuty.js'
import { branchNightAt } from '../branchSchedules.js'
import { shouldResetMorningBreak } from '../attendanceCorrection.js'
import { currentPayrollPeriod, nextPayrollPeriod, payrollEligibleForPeriod } from '../../src/payrollEligibility.js'
import { ADJUST_REASONS, ITEM_NAMES, OPEN_VIAL_DISCARD, itemMeta } from '../inventory.js'
import {
  attendanceClient, attendanceCorrectionClient, branchClient, contributionOverrideClient, employeeClient, financeClient, inventoryClient, overtimeRequestClient, payrollInputClient,
  ledgerClient, movementClient, receivedClient, refundClient, userClient, doseClient
} from '../map.js'

export const opsRouter = new ApiRouter()
opsRouter.use(requireAuth)

const ROLES = ['Superadmin', 'Admin', 'Nurse', 'PhilHealth Officer', 'Secretary'] as const
const NO_CLOCK_ROLES = ['Superadmin']
const STAFF_ROLES = ['Admin', 'Nurse', 'PhilHealth Officer', 'Secretary'] as const
const PEOPLE_ADMINS = ['Superadmin', 'Admin'] as const
const FINANCE_CATS: Record<string, string[]> = {
  Income: ['Other income', 'PhilHealth reimbursement', 'Miscellaneous income'],
  Expense: ['Utilities', 'Rent', 'Medical supplies', 'Transportation', 'Repairs & maintenance', 'Office supplies', 'Miscellaneous']
}
const REFUND_APPROVERS = ['Superadmin', 'Admin', 'Nurse', 'PhilHealth Officer', 'Secretary']
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

opsRouter.post('/inventory/open-vial/discard', requirePage('adjustments'), async (req, res) => {
  if (!['Admin', 'Superadmin', 'Nurse'].includes(req.user!.role)) return deny(res, 'Only a Nurse, Admin or Superadmin can close an open vial.')
  const parsed = z.object({
    lineId: z.string().min(1),
    requestId: z.string().uuid(),
    expectedUses: z.number().int().positive(),
    expectedBatch: z.string().min(1),
    reason: z.string().trim().min(1).max(500)
  }).safeParse(req.body)
  if (!parsed.success) return deny(res, 'Select an open vial and enter a discard reason.', 400)
  const { lineId, requestId, expectedUses, expectedBatch, reason } = parsed.data
  const user = req.user!
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "InventoryLine" WHERE id = ${lineId} FOR UPDATE`
    const line = await tx.inventoryLine.findUnique({ where: { id: lineId } })
    if (!line || !scopeBranch(user, line.branch)) return { status: 403, error: 'Stock line is unavailable at your branch.' }
    const id = 'DISCARD-' + requestId
    const prior = await tx.movement.findUnique({ where: { id } })
    if (prior) {
      if (prior.stockLineId !== lineId || prior.type !== OPEN_VIAL_DISCARD) return { status: 409, error: 'Discard request already used.' }
      return { inventory: inventoryClient(line), movement: movementClient(prior) }
    }
    if (line.batch !== expectedBatch || line.uses !== expectedUses || line.stock < 1 || line.uses >= line.usesPerVial) {
      return { status: 409, error: 'Open vial changed. Refresh inventory before trying again.' }
    }
    const discardedUses = line.usesPerVial - line.uses
    const now = new Date()
    const updated = await tx.inventoryLine.update({
      where: { id: lineId }, data: { uses: 0, stock: { decrement: 1 } }
    })
    const movement = await tx.movement.create({ data: {
      id, stockLineId: lineId, date: clinicDate(now), time: clinicTime(now), by: user.name, shift: line.shift,
      item: line.item, branch: line.branch, batch: line.batch, type: OPEN_VIAL_DISCARD,
      qty: 1, uses: discardedUses, ref: now.toISOString(), reason
    } })
    await tx.auditLog.create({ data: {
      userId: user.id, userName: user.name + ' (' + user.role + ')', module: 'Inventory', action: 'Discard open vial',
      record: line.item + ' · ' + line.batch + ' · ' + line.shift + ' · ' + id, branch: line.branch,
      oldValue: `${line.stock} vials; ${line.uses}/${line.usesPerVial} uses recorded`,
      newValue: `${updated.stock} vials; 0/${line.usesPerVial} uses recorded; ${discardedUses} uses discarded. Reason: ${reason}`,
      time: clinicDate(now) + ' · ' + clinicTime(now), device: req.userAgent
    } })
    return { inventory: inventoryClient(updated), movement: movementClient(movement) }
  }, { maxWait: 10000, timeout: 10000 })
  if ('error' in result) return deny(res, result.error!, result.status)
  return res.json(result)
})
const nowTime = () => new Date().toLocaleTimeString('en-PH', { hour: '2-digit', minute: '2-digit' })
const toMins = (t: string) => {
  const [h, m] = String(t || '').split(':').map(Number)
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null
}
const stampMins = (t: string) => {
  const m = String(t || '').trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i)
  if (!m) return -1
  let h = Number(m[1])
  const min = Number(m[2])
  const ap = (m[4] || '').toUpperCase()
  if (ap === 'PM' && h < 12) h += 12
  if (ap === 'AM' && h === 12) h = 0
  return h * 60 + min
}
const byWhen = (a: { date?: string, time?: string, id?: string }, b: { date?: string, time?: string, id?: string }) =>
  (b.date || '').localeCompare(a.date || '') || stampMins(b.time || '') - stampMins(a.time || '') || String(b.id || '').localeCompare(String(a.id || ''))
function shiftEndMins(role: string, shift: string, date = '', branch = '') {
  if (shift === 'Night Shift' || shift === 'NS') return 23 * 60
  if (role === 'PhilHealth Officer' || (date >= '2026-11-14' && (['Admin', 'Secretary'].includes(role) || (role === 'Nurse' && !['Guimba', 'Cabanatuan'].includes(branch))))) return 17 * 60
  return 16 * 60
}
function overtimeRoom(role: string, shift: string, clockOut: string, branch = '', date = '', schedule?: { morningStart:string; morningEnd:string; nurseStart:string; nurseEnd:string; nightEnd?:string | null } | null) {
  const out = toMins(clockOut)
  const policy = ['Muñoz', 'Palayan'].includes(branch) && date >= '2026-11-11' && shift !== 'Night Shift' && shift !== 'NS'
  const configuredEnd = schedule ? toMins(shift === 'Night Shift' || shift === 'NS' ? (schedule.nightEnd || '') : role === 'Nurse' ? schedule.nurseEnd : schedule.morningEnd) : null
  const end = configuredEnd ?? (policy ? 18 * 60 : shiftEndMins(role, shift, date, branch)), grace = policy || date >= '2026-11-14' ? 15 : 0
  if (out == null || out <= end + grace) return 0
  return grace ? Math.round((out - end - grace) / 60 * 10000) / 10000 : Math.round((out - end) / 60 * 100) / 100
}

function scopeBranch(user: AuthedUser, branch: string) {
  if (!canAccessBranch(user, branch)) return false
  return true
}

async function assertBranch(name: string) {
  const row = await prisma.branch.findUnique({ where: { name } })
  if (!row) throw Object.assign(new Error('Unknown branch'), { status: 400 })
  return row
}

function deny(res: { status: (n: number) => { json: (b: object) => unknown } }, msg: string, status = 403) {
  return res.status(status).json({ error: msg })
}

const invPages = ['stock', 'receiving', 'usage', 'adjustments', 'alerts', 'invreport'] as const

export async function refreshWorkspaceInventory(user: AuthedUser) {
  if (!invPages.some(p => canPage(user.role, p))) return
  const inventory = await prisma.inventoryLine.findMany({ where: user.allBranches ? {} : { branch: user.branchName || '' } })
  const branches = [...new Set(inventory.filter(row => row.date < clinicDate()).map(row => row.branch))]
  for (const branch of branches) await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'workspace-inventory:' + branch}))`
    const closed = await catchUpBranch(tx, branch)
    if (closed) await tx.auditLog.create({ data: { userId: user.id, userName: user.name + ' (' + user.role + ')', module: 'Inventory', action: 'Automatic shift catch-up', record: String(closed) + ' shifts', branch, time: clinicDate() + ' - ' + clinicTime(), device: 'Workspace refresh' } })
  })
}

export async function workspaceExtras(user: AuthedUser) {
  const canInv = invPages.some(p => canPage(user.role, p))
  const canFin = canPage(user.role, 'finance')
  const canRef = canPage(user.role, 'refunds')
  const canEmp = ['employees', 'payroll', 'payslips', 'users'].some(p => canPage(user.role, p))
  const canUsers = canPage(user.role, 'users')
  const canPay = canPage(user.role, 'payments')
  const payrollAdmin = PEOPLE_ADMINS.includes(user.role as typeof PEOPLE_ADMINS[number])
  const seeContrib = canPage(user.role, 'payroll') || canPage(user.role, 'payslips')
  const seeOt = canPage(user.role, 'attendance') || canPage(user.role, 'payslips') || canPage(user.role, 'payroll')
  const branchFilter = user.allBranches ? undefined : { branch: user.branchName || { in: [] } }
  const [branches, inventory, ledger, received, movements, finance, refunds, employees, attendance, users, payrollInputs, contributionOverrides, attendanceCorrectionRows, overtimeRequests] = await Promise.all([
    prisma.branch.findMany({ orderBy: { name: 'asc' } }),
    canInv ? prisma.inventoryLine.findMany({ where: branchFilter }) : Promise.resolve([] as InventoryLine[]),
    canInv ? prisma.ledgerRow.findMany({ where: branchFilter, orderBy: { date: 'asc' } }) : Promise.resolve([] as LedgerRow[]),
    canInv ? prisma.receivedRow.findMany({ where: branchFilter, orderBy: { date: 'asc' } }) : Promise.resolve([] as ReceivedRow[]),
    canInv ? prisma.movement.findMany({ where: branchFilter, orderBy: [{ date: 'desc' }, { id: 'desc' }] }) : Promise.resolve([] as Movement[]),
    canFin || canPay ? prisma.financeEntry.findMany({ where: branchFilter, orderBy: { date: 'desc' } }) : Promise.resolve([] as FinanceEntry[]),
    canRef || canPay ? prisma.refund.findMany({ where: branchFilter, orderBy: { requested: 'desc' } }) : Promise.resolve([] as Refund[]),
    canEmp ? prisma.employee.findMany({ orderBy: { id: 'asc' }, include: { users: { select: { email: true } }, payrollEligibilityHistory: true } }) : Promise.resolve([] as Employee[]),
    prisma.attendance.findMany({
      where: payrollAdmin ? (user.allBranches ? {} : { branch: user.branchName || '' }) : { userId: user.id },
      include: { user: { select: { employeeId: true, name: true } } },
      orderBy: { date: 'desc' }
    }),
    canUsers || payrollAdmin ? prisma.user.findMany({ orderBy: { name: 'asc' } }) : Promise.resolve([] as User[]),
    canPage(user.role, 'payroll') || canPage(user.role, 'payslips')
      ? prisma.payrollInput.findMany()
      : Promise.resolve([] as PayrollInput[]),
    seeContrib ? prisma.contributionOverride.findMany({ orderBy: { createdAt: 'desc' } }) : Promise.resolve([] as ContributionOverride[]),
    payrollAdmin
      ? prisma.auditLog.findMany({
        where: { action: { in: ['Attendance correction', 'Manual attendance recorded'] }, ...(user.allBranches ? {} : { branch: user.branchName || '' }) },
        orderBy: { createdAt: 'desc' },
        take: 200
      })
      : Promise.resolve([] as AuditLog[]),
    seeOt ? prisma.overtimeRequest.findMany({ orderBy: { date: 'desc' } }) : Promise.resolve([] as OvertimeRequest[])
  ] as const)
  const inBranch = (b: string) => user.allBranches || b === user.branchName
  const visiblePayrollInputs = payrollInputs.filter(row => payrollAdmin ? (user.allBranches || employees.some(e => e.id === row.employeeId && e.branch === user.branchName)) : row.employeeId === user.employeeId)
  const relevantEmployees = [...new Set(visiblePayrollInputs.map(row => row.employeeId))]
  const [payrollNames, attendanceEdits] = visiblePayrollInputs.length ? await Promise.all([
    prisma.user.findMany({ where: { employeeId: { in: relevantEmployees } }, select: { id: true, name: true, employeeId: true } }),
    prisma.auditLog.findMany({ where: { module: 'Attendance', OR: [{ action: { in: ['Attendance correction', 'Manual attendance recorded', 'Meal break reviewed'] } }, { action: { startsWith: 'Time In recorded at ' } }, { action: { startsWith: 'Time Out recorded at ' } }, { action: { startsWith: 'Night Time In recorded at ' } }, { action: { startsWith: 'Night Time Out recorded at ' } }], createdAt: { gte: new Date(Math.min(...visiblePayrollInputs.map(row => row.updatedAt.getTime()))) } }, select: { userId: true, action: true, record: true, time: true, createdAt: true } })
  ]) : [[], []]
  const payrollChangedAfterAttendance = (input: PayrollInput) => attendanceEdits.some(edit => {
    if (edit.createdAt <= input.updatedAt) return false
    const marker = / · \[employee:([^\]]+)\]$/.exec(edit.record)
    const clean = edit.record.replace(/ · \[employee:[^\]]+\]$/, '')
    const parts = clean.split(' · ')
    const clockEvent = /^(Night )?Time (In|Out) recorded at /.test(edit.action)
    const recordDate = clockEvent ? edit.time.slice(0,10) : edit.action === 'Meal break reviewed' ? attendance.find(a => a.id === parts[0])?.date : parts[0]
    if (!recordDate || currentPayrollPeriod(recordDate) !== input.periodId) return false
    if (marker) return marker[1] === input.employeeId
    if (clockEvent) return payrollNames.some(person => person.employeeId === input.employeeId && person.id === edit.userId)
    if (edit.action === 'Meal break reviewed') return attendance.some(a => a.id === parts[0] && a.user.employeeId === input.employeeId)
    const name = parts.at(-1)
    return payrollNames.some(person => person.employeeId === input.employeeId && person.name === name) || employees.some(person => person.id === input.employeeId && person.name === name)
  })
  const nurseDuty = process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? new Map((await nursesByDuty(prisma)).map(n=>[n.id,n.dutyBranch])) : null
  const schedules = process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? await prisma.branchSchedule.findMany({orderBy:{effectiveFrom:'desc'}}) : []
  return {
    branches: branches.map(b=>{const versions=schedules.filter(s=>s.branchName===b.name);const current=versions.find(s=>s.effectiveFrom<=clinicDate());return {...branchClient(b),...(process.env.TEMPORARY_BRANCH_ENABLED==='true'?{night:current?.nightEnabled??b.night,schedules:versions}:{})}}),
    inventory: inventory.filter(x => inBranch(x.branch)).map(inventoryClient),
    ledger: ledger.filter(x => inBranch(x.branch)).map(ledgerClient),
    received: received.filter(x => inBranch(x.branch)).map(receivedClient),
    movements: movements.filter(x => inBranch(x.branch)).map(movementClient).sort(byWhen),
    finance: finance.filter(x => inBranch(x.branch)).map(financeClient),
    refunds: refunds.filter(x => inBranch(x.branch)).map(refundClient),
    employees: employees.filter(e => inBranch(e.branch) || e.id === user.employeeId || (!!nurseDuty?.get(e.id) && inBranch(nurseDuty.get(e.id)!))).map(e => ({ ...employeeClient(e), ...(nurseDuty?.has(e.id) ? { dutyBranch: nurseDuty.get(e.id) } : {}), ...(!payrollAdmin ? { referenceNumber: undefined, employmentClassification: undefined, workArrangement: undefined } : {}), ...(!payrollAdmin && e.id !== user.employeeId ? { rate: undefined, hours: undefined, officer: undefined, payroll: undefined, payrollEligibilityHistory: undefined, benefits: undefined, email: undefined, logins: undefined } : {}) })),
    attendance: attendance.map(attendanceClient),
    users: users.map(userClient),
    payrollInputs: visiblePayrollInputs.map(row => ({ ...payrollInputClient(row), attendanceChanged: payrollChangedAfterAttendance(row) })),
    contributionOverrides: contributionOverrides.filter(row => {
      if (!payrollAdmin) return row.employeeId === user.employeeId
      if (user.allBranches) return true
      return employees.some(e => e.id === row.employeeId && e.branch === user.branchName)
    }).map(contributionOverrideClient),
    attendanceCorrections: attendanceCorrectionRows.map(attendanceCorrectionClient),
    overtimeRequests: overtimeRequests.filter(row => {
      if (!payrollAdmin) return row.employeeId === user.employeeId
      if (user.allBranches) return true
      return employees.some(e => e.id === row.employeeId && e.branch === user.branchName)
    }).map(overtimeRequestClient)
  }
}

opsRouter.get('/ops', requirePage('dashboard'), async (req, res) => {
  res.json(await workspaceExtras(req.user!))
})

opsRouter.get('/clock', requireAuth, (_req, res) => res.json({ serverTime: new Date().toISOString() }))

const batchCorrectionSchema = z.object({
  expectedBatch: z.string().trim().min(1).max(100), expectedExpiry: dateStr,
  batch: z.string().trim().min(1).max(100), expiry: dateStr,
  reason: z.string().trim().min(1).max(500)
}).strict()
opsRouter.patch('/inventory/batches/:id', requirePage('stock'), async (req, res) => {
  if (!['Admin','Superadmin','Nurse'].includes(req.user!.role)) return deny(res, 'Only a Nurse, Admin or Superadmin may correct stock details.', 403)
  const parsed = batchCorrectionSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Enter a valid batch number, expiration date and reason.', 400)
  const { expectedBatch, expectedExpiry, batch, expiry, reason } = parsed.data
  const validDate = new Date(expiry + 'T00:00:00Z')
  if (!Number.isFinite(validDate.getTime()) || validDate.toISOString().slice(0, 10) !== expiry) return deny(res, 'Enter a valid expiration date.', 400)
  if (batch === expectedBatch && expiry === expectedExpiry) return deny(res, 'Change the batch number or expiration date.', 400)
  try {
    const result = await prisma.$transaction(async tx => {
      const locked = await tx.$queryRaw<Array<{id:string}>>`SELECT "id" FROM "InventoryLine" WHERE "id"=${req.params.id} FOR UPDATE`
      if (!locked.length) throw new Error('Batch not found.')
      const line = await tx.inventoryLine.findUniqueOrThrow({ where: { id: req.params.id } })
      if (!scopeBranch(req.user!, line.branch)) throw new Error('This is not your branch.')
      if (line.batch !== expectedBatch || line.expiry !== expectedExpiry) throw new Error('Batch changed. Reload and try again.')
      const other = await tx.inventoryLine.findMany({ where: { branch: line.branch, item: line.item, batch: { equals: line.batch, mode: 'insensitive' }, id: { not: line.id } } })
      const duplicate = await tx.inventoryLine.findFirst({ where: { branch: line.branch, item: line.item, batch: { equals: batch, mode: 'insensitive' }, expiry, id: { not: line.id } } })
      if (duplicate) throw new Error('Another stock line already has this batch number and expiry. Ask Admin to review it.')
      if (batch.toLowerCase() !== line.batch.toLowerCase()) {
        const targetLegacy = await Promise.all([
          tx.receivedRow.count({ where: { branch: line.branch, item: line.item, batch: { equals: batch, mode:'insensitive' }, stockLineId:null } }),
          tx.movement.count({ where: { branch: line.branch, item: line.item, batch: { equals: batch, mode:'insensitive' }, stockLineId:null } }),
          tx.dose.count({ where: { branch: line.branch, brand: line.item, batch: { equals: batch, mode:'insensitive' }, externalFacility:'', stockLineId:null } })
        ])
        if (targetLegacy.some(Boolean)) throw new Error('Another stock history already uses that batch number. Ask Admin to review it.')
      }
      const scope = { branch: line.branch, item: line.item, batch: line.batch }
      const unlinkedReceived = await tx.receivedRow.findMany({ where: { ...scope, stockLineId: null } })
      const unlinkedMoves = await tx.movement.count({ where: { ...scope, stockLineId: null } })
      const unlinkedDoses = await tx.dose.count({ where: { branch: line.branch, brand: line.item, batch: line.batch, externalFacility: '', stockLineId: null } })
      const unlinkedOther = await tx.otherTreatment.count({ where: { branch: line.branch, product: line.item, batch: line.batch, stockLineId: null } })
      const ambiguous = unlinkedReceived.some(row => row.expiry !== line.expiry) || (other.length > 0 && (unlinkedReceived.length || unlinkedMoves || unlinkedDoses || unlinkedOther))
      if (ambiguous || unlinkedOther) throw new Error('Some historical records cannot be linked to one expiry. Ask Admin to review before correcting this stock.')
      const transfers = await tx.movement.count({ where: { ...scope, OR: [{type:'Transfer in'}, {type:'Adjustment · Transfer to other branch'}] } })
      if (transfers) throw new Error('This batch has branch transfers. Review the affected branches before correcting it.')
      const includeLegacy = other.length === 0
      const linked = includeLegacy ? { OR: [{ stockLineId: line.id }, { stockLineId: null }] } : { stockLineId: line.id }
      const inventory = await tx.inventoryLine.update({ where: { id: line.id }, data: { batch, expiry } })
      const ledgerResult = await tx.ledgerRow.updateMany({ where: { stockId: line.id, batch: line.batch }, data: { batch } })
      const receivedResult = await tx.receivedRow.updateMany({ where: { ...scope, ...linked }, data: { batch, expiry, stockLineId: line.id } })
      const movementResult = await tx.movement.updateMany({ where: { ...scope, ...linked }, data: { batch, stockLineId: line.id } })
      const doseResult = await tx.dose.updateMany({ where: { branch: line.branch, brand: line.item, batch: line.batch, externalFacility: '', ...linked }, data: { batch, stockLineId: line.id } })
      const otherResult = await tx.otherTreatment.updateMany({ where: { stockLineId: line.id }, data: { batch, stockExpiry: expiry } })
      await tx.auditLog.create({ data: { userId:req.user!.id, userName:req.user!.name+' ('+req.user!.role+')', module:'Inventory', action:'Batch and expiry corrected', record:line.id, branch:line.branch, oldValue:JSON.stringify({item:line.item,batch:line.batch,expiry:line.expiry}), newValue:JSON.stringify({item:line.item,batch,expiry,reason,records:{ledger:ledgerResult.count,received:receivedResult.count,movements:movementResult.count,doses:doseResult.count,otherTreatments:otherResult.count}}), time:clinicDate()+' · '+clinicTime(), device:req.userAgent } })
      const [ledger,received,movements,doses] = await Promise.all([
        tx.ledgerRow.findMany({where:{stockId:line.id}}), tx.receivedRow.findMany({where:{stockLineId:line.id}}),
        tx.movement.findMany({where:{stockLineId:line.id}}), tx.dose.findMany({where:{stockLineId:line.id}})
      ])
      return { inventory:inventoryClient(inventory), ledger:ledger.map(ledgerClient), received:received.map(receivedClient), movements:movements.map(movementClient), doses:doses.map(doseClient) }
    }, { isolationLevel:'Serializable' })
    return res.json(result)
  } catch(error) {
    const message=error instanceof Error?error.message:'Unable to correct stock details.'
    if(error && typeof error==='object' && 'code' in error && error.code==='P2034') return deny(res,'Stock changed while correcting the batch. Reload and try again.',409)
    if(message==='This is not your branch.') return deny(res,message,403)
    if(/^(Batch|Another stock|This batch|Some historical)/.test(message)) return deny(res,message,409)
    throw error
  }
})

// Refresh stock alerts without loading the entire clinical workspace.
opsRouter.get('/inventory/alerts-snapshot', requirePage('alerts'), async (req, res) => {
  const user = req.user!
  const rows = await prisma.inventoryLine.findMany({ where: user.allBranches ? {} : { branch: user.branchName || '' } })
  return res.json({ inventory: rows.map(inventoryClient) })
})

const stockInSchema = z.object({
  item: z.enum(ITEM_NAMES as unknown as [string, ...string[]]),
  branch: z.string().min(1),
  date: dateStr,
  shift: z.enum(['MS', 'NS']).optional().default('MS'),
  quantity: z.coerce.number().int().positive(),
  batch: z.string().trim().min(1),
  expiry: dateStr,
  remark: z.string().optional().default(''),
  signature: z.string().optional().default('')
})

opsRouter.post('/inventory/stock-in', requireAny('stock', 'receiving', 'alerts'), async (req, res) => {
  const parsed = stockInSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, parsed.error.issues[0]?.message || 'Batch no. and expiration date are required', 400)
  const form = parsed.data
  if (form.expiry < clinicDate()) return deny(res, 'Expiration date cannot be before today', 400)
  if (!scopeBranch(req.user!, form.branch)) return deny(res, 'This is not your branch')
  const storedBranch = await prisma.branch.findUnique({ where: { name: form.branch } })
  const branchRow = storedBranch ? {...storedBranch,night:await branchNightAt(prisma,storedBranch,form.date)} : null
  if (branchRow && !branchRow.night) form.shift = 'MS'
  const meta = itemMeta(form.item)
  if (!meta) return deny(res, 'Unknown item', 400)
  const qty = form.quantity
  const result = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'stock-in:' + form.branch + ':' + form.item}))`
    await catchUpBranch(tx, form.branch)
    const open = await tx.inventoryLine.findFirst({ where: { branch: form.branch } })
    if (open) {
      form.date = open.date
      form.shift = branchRow?.night && open.shift === 'NS' ? 'NS' : 'MS'
    }
    const existing = await tx.inventoryLine.findMany({ where: { item: form.item, branch: form.branch } })
    const before = existing.reduce((a, x) => a + x.stock, 0)
    const matches = existing.filter(x => x.batch.toLowerCase() === form.batch.toLowerCase() && x.expiry === form.expiry)
    if (matches.length > 1) throw new Error('Duplicate stock lines require Admin review before receiving more stock.')
    const line = matches[0]
    let saved
    if (line) {
      saved = await tx.inventoryLine.update({
        where: { id: line.id },
        data: { received: line.received + qty, stock: line.stock + qty, ...(branchRow && !branchRow.night ? { shift: 'MS' as const } : {}) }
      })
    } else {
      saved = await tx.inventoryLine.create({
        data: {
          id: await nextId(tx.inventoryLine, 'STK-', 3),
          item: form.item,
          type: meta.type,
          branch: form.branch,
          batch: form.batch,
          expiry: form.expiry,
          stock: qty,
          begin: 0,
          received: qty,
          used: 0,
          uses: 0,
          usesPerVial: meta.usesPerVial || 0,
          date: form.date,
          shift: form.shift,
          unit: meta.unit,
          threshold: meta.threshold
        }
      })
    }
    const received = await tx.receivedRow.create({
      data: {
        id: await nextId(tx.receivedRow, 'RCV-', 3),
        stockLineId: saved.id,
        date: form.date,
        shift: form.shift,
        item: form.item,
        branch: form.branch,
        batch: saved.batch,
        expiry: form.expiry,
        received: qty,
        remaining: before,
        total: before + qty
      }
    })
    const movement = await tx.movement.create({
      data: {
        id: await nextId(tx.movement, 'MOV-', 4),
        stockLineId: saved.id,
        date: form.date,
        time: nowTime(),
        by: req.user!.name,
        shift: form.shift,
        item: form.item,
        branch: form.branch,
        type: 'Stock In',
        qty,
        batch: saved.batch,
        ref: 'Receiving',
        reason: form.remark || ''
      }
    })
    return { saved, received, movement }
  })
  await audit(req, { module: 'Inventory', action: 'Stock In recorded · ' + qty + ' ' + form.item + ' at ' + form.branch, record: result.saved.id, branch: form.branch })
  res.json({
    line: inventoryClient(result.saved),
    received: receivedClient(result.received),
    movement: movementClient(result.movement)
  })
})

const stockOutSchema = z.object({
  item: z.enum(ITEM_NAMES as unknown as [string, ...string[]]),
  branch: z.string().min(1),
  date: dateStr,
  shift: z.enum(['MS', 'NS']).optional().default('MS'),
  quantity: z.coerce.number().int().positive(),
  line: z.string().optional().default(''),
  remark: z.string().optional().default(''),
  signature: z.string().optional().default('')
})

opsRouter.post('/inventory/stock-out', requireAny('usage', 'stock'), async (req, res) => {
  const parsed = stockOutSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Enter a valid quantity', 400)
  const form = parsed.data
  if (!scopeBranch(req.user!, form.branch)) return deny(res, 'This is not your branch')
  const storedBranch = await prisma.branch.findUnique({ where: { name: form.branch } })
  const branchRow = storedBranch ? {...storedBranch,night:await branchNightAt(prisma,storedBranch,form.date)} : null
  if (branchRow && !branchRow.night) form.shift = 'MS'
  const existing = await prisma.inventoryLine.findMany({ where: { item: form.item, branch: form.branch } })
  const fifo = existing.filter(x => x.stock > 0 && x.expiry >= clinicDate()).sort((a, b) => a.expiry.localeCompare(b.expiry))
  const line = existing.find(x => x.id === form.line) || fifo[0] || existing[0]
  if (!line) return deny(res, 'No stock line for this item at ' + form.branch, 400)
  if (form.quantity > line.stock) return deny(res, 'Insufficient stock on hand (' + line.stock + ')', 409)
  const result = await prisma.$transaction(async tx => {
    await catchUpBranch(tx, form.branch)
    const open = await tx.inventoryLine.findFirst({ where: { branch: form.branch } })
    if (open) {
      form.date = open.date
      form.shift = branchRow?.night && open.shift === 'NS' ? 'NS' : 'MS'
    }
    const current = await tx.inventoryLine.findUnique({ where: { id: line.id } })
    const live = current || line
    const saved = await tx.inventoryLine.update({
      where: { id: live.id },
      data: { stock: live.stock - form.quantity, used: live.used + form.quantity, ...(branchRow && !branchRow.night ? { shift: 'MS' as const } : {}) }
    })
    const movement = await tx.movement.create({
      data: {
        id: await nextId(tx.movement, 'MOV-', 4),
        stockLineId: line.id,
        date: form.date,
        time: nowTime(),
        by: req.user!.name,
        shift: form.shift,
        item: line.item,
        branch: line.branch,
        type: 'Stock Out',
        qty: -form.quantity,
        batch: line.batch,
        ref: '',
        reason: form.remark || ''
      }
    })
    return { saved, movement }
  })
  await audit(req, { module: 'Inventory', action: 'Stock Out recorded', record: line.item + ' ' + line.batch, branch: line.branch, oldValue: String(line.stock), newValue: String(result.saved.stock) })
  res.json({ line: inventoryClient(result.saved), movement: movementClient(result.movement) })
})

const adjustSchema = z.object({
  item: z.enum(ITEM_NAMES as unknown as [string, ...string[]]),
  branch: z.string().min(1),
  date: dateStr,
  shift: z.enum(['MS', 'NS']).optional().default('MS'),
  quantity: z.coerce.number().int().positive(),
  line: z.string().optional().default(''),
  reason: z.enum(ADJUST_REASONS),
  direction: z.enum(['Increase', 'Decrease']).optional().default('Decrease'),
  to: z.string().optional().default(''),
  remark: z.string().trim().min(1, 'A reason / remark is required for adjustments'),
  signature: z.string().optional().default('')
})

opsRouter.post('/inventory/adjust', requirePage('adjustments'), async (req, res) => {
  const parsed = adjustSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, parsed.error.issues[0]?.message || 'A reason / remark is required for adjustments', 400)
  const form = parsed.data
  if (!scopeBranch(req.user!, form.branch)) return deny(res, 'This is not your branch')
  const storedBranch = await prisma.branch.findUnique({ where: { name: form.branch } })
  const branchRow = storedBranch ? {...storedBranch,night:await branchNightAt(prisma,storedBranch,form.date)} : null
  if (branchRow && !branchRow.night) form.shift = 'MS'
  const existing = await prisma.inventoryLine.findMany({ where: { item: form.item, branch: form.branch } })
  const line = existing.find(x => x.id === form.line)
  if (!line) return deny(res, 'Select a valid batch for this item and branch.', 400)
  if (form.reason === 'Expired' && line.expiry >= clinicDate()) return deny(res, 'This batch is not yet expired.', 400)
  const decrease = form.reason !== 'Correction' || form.direction === 'Decrease'
  if (decrease && form.quantity > line.stock) return deny(res, 'Insufficient stock on hand (' + line.stock + ')', 409)
  if (form.reason === 'Transfer to other branch') {
    if (!form.to || form.to === form.branch) return deny(res, 'Receiving branch is required', 400)
    await assertBranch(form.to)
  }
  const result = await prisma.$transaction(async tx => {
    await catchUpBranch(tx, form.branch)
    const open = await tx.inventoryLine.findFirst({ where: { branch: form.branch } })
    if (open) {
      form.date = open.date
      form.shift = branchRow?.night && open.shift === 'NS' ? 'NS' : 'MS'
    }
    const changed = await tx.inventoryLine.updateMany({
      where: { id: line.id, ...(decrease ? { stock: { gte: form.quantity } } : {}) },
      data: { stock: { increment: decrease ? -form.quantity : form.quantity }, ...(branchRow && !branchRow.night ? { shift: 'MS' as const } : {}) }
    })
    if (!changed.count) return null
    const source = await tx.inventoryLine.findUniqueOrThrow({ where: { id: line.id } })
    const lines = [source]
    const movements: Movement[] = []
    let received: ReceivedRow | null = null
    movements.push(await tx.movement.create({
      data: {
        id: await nextId(tx.movement, 'MOV-', 4),
        stockLineId: line.id,
        date: form.date,
        time: nowTime(),
        by: req.user!.name,
        shift: form.shift,
        item: line.item,
        branch: line.branch,
        type: 'Adjustment · ' + form.reason,
        qty: decrease ? -form.quantity : form.quantity,
        batch: line.batch,
        ref: form.reason === 'Transfer to other branch' ? 'less ' + form.quantity + ' (' + form.to + ')' : '',
        reason: form.remark
      }
    }))
    if (form.reason === 'Transfer to other branch') {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'stock-in:' + form.to + ':' + form.item}))`
      await catchUpBranch(tx, form.to)
      const destBranch = await tx.branch.findUnique({ where: { name: form.to } })
      const destAll = await tx.inventoryLine.findMany({ where: { item: line.item, branch: form.to } })
      const before = destAll.reduce((a, x) => a + x.stock, 0)
      const dest = destAll.find(x => x.batch.toLowerCase() === line.batch.toLowerCase() && x.expiry === line.expiry)
      const anyOpen = destAll[0] || await tx.inventoryLine.findFirst({ where: { branch: form.to } })
      const destShift = destBranch?.night ? (anyOpen?.shift || form.shift) : 'MS'
      const destDate = anyOpen?.date || form.date
      let destLine
      if (dest) {
        destLine = await tx.inventoryLine.update({
          where: { id: dest.id },
          data: { stock: dest.stock + form.quantity, received: dest.received + form.quantity, shift: destShift, date: destDate }
        })
      } else {
        destLine = await tx.inventoryLine.create({
          data: {
            id: await nextId(tx.inventoryLine, 'STK-', 3),
            item: line.item,
            type: line.type,
            branch: form.to,
            batch: line.batch,
            expiry: line.expiry,
            stock: form.quantity,
            begin: 0,
            received: form.quantity,
            used: 0,
            uses: 0,
            usesPerVial: line.usesPerVial,
            date: destDate,
            shift: destShift,
            unit: line.unit,
            threshold: line.threshold
          }
        })
      }
      if (!destBranch?.night) {
        await tx.inventoryLine.updateMany({ where: { branch: form.to, shift: 'NS' }, data: { shift: 'MS' } })
      }
      lines.push(destLine)
      received = await tx.receivedRow.create({
        data: {
          id: await nextId(tx.receivedRow, 'RCV-', 3),
          stockLineId: destLine.id,
          date: destDate,
          shift: destShift,
          item: line.item,
          branch: form.to,
          batch: line.batch,
          expiry: line.expiry,
          received: form.quantity,
          remaining: before,
          total: before + form.quantity
        }
      })
      movements.push(await tx.movement.create({
        data: {
          id: await nextId(tx.movement, 'MOV-', 4),
          stockLineId: destLine.id,
          date: destDate,
          time: nowTime(),
          by: req.user!.name,
          shift: destShift,
          item: line.item,
          branch: form.to,
          type: 'Transfer in',
          qty: form.quantity,
          batch: line.batch,
          ref: 'From ' + line.branch,
          reason: form.remark
        }
      }))
    }
    return { lines, movements, received }
  })
  if (!result) return deny(res, 'Stock changed or is insufficient. Refresh and try again.', 409)
  await audit(req, {
    module: 'Inventory',
    action: 'Stock adjustment · ' + form.reason,
    record: line.item + ' ' + line.batch,
    branch: line.branch,
    oldValue: String(result.lines[0].stock + (decrease ? form.quantity : -form.quantity)),
    newValue: String(result.lines[0].stock)
  })
  res.json({
    lines: result.lines.map(inventoryClient),
    movements: result.movements.map(movementClient),
    received: result.received ? receivedClient(result.received) : null
  })
})

opsRouter.post('/inventory/close-shift', requireAny(...invPages), async (req, res) => {
  const branch = String(req.body.branch || '')
  if (!branch) return deny(res, 'Branch is required', 400)
  if (!scopeBranch(req.user!, branch)) return deny(res, 'This is not your branch')
  const branchRow = await prisma.branch.findUnique({ where: { name: branch } })
  if (!branchRow) return deny(res, 'Unknown branch', 400)
  const nightAvailable = await branchNightAt(prisma,branchRow,clinicDate())
  if (!nightAvailable) return deny(res, branch + ' stays on the morning shift. There is no night shift to close.', 400)
  const ls = await prisma.inventoryLine.findMany({ where: { branch } })
  if (!ls.length) return deny(res, 'No stock lines at ' + branch, 400)
  const today = clinicDate()
  const signature = String(req.body.signature || req.user!.name)
  if (ls.some(x => x.date > today)) return deny(res, 'The open shift is already on a later date. Close only ends today’s morning. The next morning opens on its own.', 400)
  if (ls.some(x => x.date < today)) {
    const before = new Set((await prisma.ledgerRow.findMany({ where: { branch }, select: { id: true } })).map(x => x.id))
    await prisma.$transaction(tx => catchUpBranch(tx, branch, signature))
    const [ledger, inventory] = await Promise.all([
      prisma.ledgerRow.findMany({ where: { branch } }),
      prisma.inventoryLine.findMany({ where: { branch } })
    ])
    const msg = branch + ' missed shifts were filed. Today’s morning is open. Close it when the morning shift ends.'
    await audit(req, { module: 'Inventory', action: msg, record: branch, branch })
    return res.json({
      message: msg,
      ledger: ledger.filter(x => !before.has(x.id)).map(ledgerClient),
      inventory: inventory.map(inventoryClient)
    })
  }
  if (ls.some(x => x.shift === 'NS')) return deny(res, 'Night shift is already open. It stays on tonight. Tomorrow’s morning opens on its own.', 400)
  const result = await prisma.$transaction(tx => closeShiftOnce(tx, {...branchRow,night:nightAvailable}, ls, signature))
  const msg = branch + ' morning shift closed · Night Shift now open (4:00 PM – 11:00 PM). Tomorrow’s morning opens on its own.'
  await audit(req, { module: 'Inventory', action: msg, record: branch, branch })
  res.json({
    message: msg,
    ledger: result.ledger.map(ledgerClient),
    inventory: result.inventory.map(inventoryClient)
  })
})

const financeSchema = z.object({
  type: z.enum(['Income', 'Expense']),
  date: dateStr,
  branch: z.string().min(1),
  category: z.string().min(1),
  description: z.string().trim().min(1),
  amount: z.coerce.number().positive(),
  reference: z.string().optional().default(''),
  remarks: z.string().optional().default('')
})

opsRouter.post('/finance', requirePage('finance'), async (req, res) => {
  const parsed = financeSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Description and amount are required', 400)
  const form = parsed.data
  if (!scopeBranch(req.user!, form.branch)) return deny(res, 'This is not your branch')
  await assertBranch(form.branch)
  const allowed = FINANCE_CATS[form.type] || []
  if (!allowed.includes(form.category)) return deny(res, 'Unknown finance category', 400)
  const created = await prisma.financeEntry.create({
    data: {
      id: await nextId(prisma.financeEntry, 'FIN-', 3),
      ...form,
      by: req.user!.name
    }
  })
  await audit(req, { module: 'Finance', action: form.type + ' entry recorded', record: created.id, branch: form.branch, newValue: String(form.amount) })
  res.json(financeClient(created))
})

const refundSchema = z.object({
  payment: z.string().min(1),
  amount: z.coerce.number().positive(),
  reason: z.string().trim().min(1),
  requested: dateStr.optional()
})

// A referral refund batch is atomic: one refund is recorded per paid transaction.
const referralRefundSchema = z.object({
  encounterId: z.string().min(1), payments: z.array(z.string().min(1)).min(1).max(100),
  reason: z.string().trim().min(1).max(500)
}).strict()
opsRouter.post('/refunds/referral-batch', requirePage('refunds'), async (req, res) => {
  const parsed = referralRefundSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Select at least one transaction and enter a reason.', 400)
  const { encounterId, payments, reason } = parsed.data
  if (new Set(payments).size !== payments.length) return deny(res, 'Duplicate transactions are not allowed.', 400)
  try {
    const result = await prisma.$transaction(async tx => {
      const referral = await tx.referral.findFirst({ where: { encounterId, status: 'Accepted' } })
      if (!referral || !scopeBranch(req.user!, referral.from)) throw new Error('An accepted referral at the original paying branch is required.')
      const selected = await tx.payment.findMany({ where: { id: { in: payments }, encounterId, branch: referral.from, status: 'Paid' } })
      if (selected.length !== payments.length) throw new Error('One or more payments are unavailable at this branch.')
      const keys = selected.map(p => p.txn || p.id)
      if (new Set(keys).size !== keys.length) throw new Error('Select each transaction only once.')
      for (const key of [...keys].sort()) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'referral-refund:' + key}))`
      const allPaid = await tx.payment.findMany({ where: { encounterId, branch: referral.from, status: 'Paid' } })
      const oldRefunds = await tx.refund.findMany({ where: { payment: { in: allPaid.map(p=>p.id) }, NOT: { status: 'Rejected' } } })
      // Legacy referrals sometimes recorded multiple transaction totals against a single one.
      for (const refund of oldRefunds) {
        const source = allPaid.find(p=>p.id===refund.payment)
        if (!source) continue
        const group = allPaid.filter(p=>source.txn ? p.txn===source.txn : p.id===source.id)
        const cap = group.reduce((sum,p)=>sum+Math.round(Number(p.amount)*100),0)
        if (Math.round(Number(refund.amount)*100)>cap) throw new Error('An older combined refund needs administrator review before another request.')
      }
      const created: Refund[] = []
      for (const p of selected) {
        const group = allPaid.filter(x=>p.txn ? x.txn===p.txn : x.id===p.id)
        const ids = group.map(x=>x.id)
        const cap = group.reduce((sum,x)=>sum+Math.round(Number(x.amount)*100),0)
        const used = oldRefunds.filter(x=>ids.includes(x.payment)).reduce((sum,x)=>sum+Math.round(Number(x.amount)*100),0)
        const remaining = cap-used
        if (remaining<=0) throw new Error('A selected transaction has already been fully requested or refunded.')
        const row = await tx.refund.create({ data: { id:'RFD-'+randomUUID(), reference:await issueRefundReference(tx,p.branch,clinicDate()), patient:p.patient, payment:p.id, branch:p.branch, amount:remaining/100, reason, requested:clinicDate(), status:'Pending' } })
        await tx.auditLog.create({ data: { userId:req.user!.id, userName:req.user!.name+' ('+req.user!.role+')', module:'Refund', action:'Referral refund requested', record:row.id, branch:p.branch, oldValue:p.txn||p.id, newValue:String(row.amount), time:clinicDate()+' · '+clinicTime(), device:req.userAgent } })
        created.push(row)
      }
      return created
    })
    return res.json({ refunds: result.map(refundClient) })
  } catch (err) {
    if (err instanceof Error) return deny(res, err.message, 409)
    throw err
  }
})

opsRouter.post('/refunds', requirePage('refunds'), async (req, res) => {
  const parsed = refundSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Select a payment and enter an amount', 400)
  if (!Number.isSafeInteger(Math.round(parsed.data.amount * 100)) || Math.abs(parsed.data.amount * 100 - Math.round(parsed.data.amount * 100)) > 0.000001) return deny(res, 'Enter an amount with at most two decimal places.', 400)
  if (parsed.data.payment.startsWith('OTP-')) {
    const otherPay = await prisma.otherTreatmentPayment.findUnique({
      where: { id: parsed.data.payment }, include: { treatment: { include: { patient: { select: { name: true } } } } }
    })
    if (!otherPay) return deny(res, 'Select a paid treatment.', 400)
    const treatment = otherPay.treatment
    if (!scopeBranch(req.user!, treatment.branch)) return deny(res, 'This is not your branch')
    if (treatment.status !== 'Cancelled') return deny(res, 'Cancel the pending treatment before requesting a refund.', 409)
    const requestedCents = Math.round(parsed.data.amount * 100)
    if (!Number.isSafeInteger(requestedCents) || Math.abs(parsed.data.amount * 100 - requestedCents) > 0.000001)
      return deny(res, 'Enter an amount with at most two decimal places.', 400)
    const result = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'other-refund:' + otherPay.id}))`
      const refunds = await tx.refund.findMany({ where: { payment: otherPay.id, NOT: { status: 'Rejected' } } })
      const used = refunds.reduce((sum, x) => sum + Math.round(Number(x.amount) * 100), 0)
      if (requestedCents > otherPay.amountCentavos - used) return null
      const created = await tx.refund.create({ data: {
        id: 'RFO-' + randomUUID(), reference:await issueRefundReference(tx,treatment.branch,parsed.data.requested || clinicDate()), patient: treatment.patient.name, payment: otherPay.id,
        branch: treatment.branch, amount: requestedCents / 100, reason: parsed.data.reason,
        requested: parsed.data.requested || clinicDate(), status: 'Pending'
      } })
      await tx.auditLog.create({ data: {
        userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')',
        module: 'Refund', action: 'Other treatment refund requested', record: created.id,
        branch: treatment.branch, time: clinicDate() + ' · ' + nowTime(), device: req.userAgent
      } })
      return created
    })
    if (!result) return deny(res, 'Refund exceeds the remaining payment amount.', 409)
    return res.json(refundClient(result))
  }
  try {
    const created = await prisma.$transaction(async tx => {
      const pay = await tx.payment.findUnique({ where: { id: parsed.data.payment } })
      if (!pay || pay.status !== 'Paid') throw new Error('Select a paid payment.')
      if (!scopeBranch(req.user!, pay.branch)) throw new Error('This is not your branch.')
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'referral-refund:' + (pay.txn || pay.id)}))`
      if (await tx.referral.findFirst({ where: { encounterId: pay.encounterId, from: pay.branch, status: 'Accepted' } })) throw new Error('Use Request referral refund for an accepted referral.')
      const siblings = pay.txn ? await tx.payment.findMany({ where: { txn: pay.txn, status: 'Paid' } }) : [pay]
      const cap = siblings.reduce((sum, p) => sum + Number(p.amount || 0), 0)
      const existing = await tx.refund.findMany({ where: { payment: { in: siblings.map(p=>p.id) }, NOT: { status:'Rejected' } } })
      const remaining = refundRemaining(cap, existing, siblings.map(p=>p.id))
      if (remaining <= 0 || parsed.data.amount > remaining) throw new Error('Refund cannot exceed the remaining amount.')
      const enc = await tx.encounter.findUnique({ where: { id: pay.encounterId } })
      if (enc) {
        const doses = await tx.dose.findMany({ where: { encounterId: { in: [enc.id, enc.continuedFromEncounterId || '', enc.receivingEncounterId || ''].filter(Boolean) } } })
        if (!refundEligible(enc, doses)) throw new Error('Refund window closed · allowed only until the scheduled Day 7')
      }
      const row = await tx.refund.create({ data: { id:'RFD-'+randomUUID(), reference:await issueRefundReference(tx,pay.branch,parsed.data.requested || clinicDate()), patient:pay.patient, payment:pay.id, branch:pay.branch, amount:parsed.data.amount, reason:parsed.data.reason, requested:parsed.data.requested || clinicDate(), status:'Pending' } })
      await tx.auditLog.create({ data: { userId:req.user!.id, userName:req.user!.name+' ('+req.user!.role+')', module:'Refund', action:'Refund requested at original paying branch', record:row.id, branch:pay.branch, time:clinicDate()+' · '+clinicTime(), device:req.userAgent } })
      return row
    })
    return res.json(refundClient(created))
  } catch (err) {
    if (err instanceof Error) return deny(res, err.message, 409)
    throw err
  }
})

opsRouter.post('/refunds/:id/status', requirePage('refunds'), async (req, res) => {
  const status = String(req.body.status || '')
  if (!['Approved', 'Rejected', 'Refunded'].includes(status)) return deny(res, 'Unknown refund status', 400)
  const row = await prisma.refund.findUnique({ where: { id: req.params.id } })
  if (!row) return deny(res, 'Refund not found', 404)
  if (status === 'Approved' || status === 'Rejected') {
    if (!REFUND_APPROVERS.includes(req.user!.role)) return deny(res, 'Awaiting approver')
    if (row.status !== 'Pending') return deny(res, 'Refund is not pending', 409)
  }
  if (status === 'Refunded') {
    if (row.status !== 'Approved') return deny(res, 'Refund must be approved first', 409)
    if (!req.user!.allBranches && req.user!.branchName !== row.branch) {
      return deny(res, 'Process at ' + row.branch)
    }
  }
  const updated = await prisma.refund.update({
    where: { id: row.id },
    data: {
      status,
      approvedBy: ['Approved', 'Rejected'].includes(status) ? req.user!.name : row.approvedBy,
      processedBy: status === 'Refunded' ? req.user!.name : row.processedBy,
      refunded: status === 'Refunded' ? clinicDate() : row.refunded
    }
  })
  await audit(req, { module: 'Refund', action: 'Refund ' + status.toLowerCase(), record: row.id, branch: row.branch, oldValue: row.status, newValue: status })
  res.json(refundClient(updated))
})


async function activeOwnNurse(user: AuthedUser) {
  if (user.role !== 'Nurse' || !user.employeeId) return null
  const employee = await prisma.employee.findUnique({ where: { id: user.employeeId } })
  return employee?.role === 'Nurse' && employee.status === 'Active' ? employee : null
}

opsRouter.get('/my-signature', async (req, res) => {
  const employee = await activeOwnNurse(req.user!)
  if (!employee) return deny(res, 'An active nurse account linked to an employee is required.', 403)
  const row = await prisma.staffSignature.findFirst({ where: { kind: 'Nurse', employeeId: employee.id } })
  return res.json({ name: employee.name, branch: employee.branch, signature: row ? { image: row.image, method: row.method, active: row.active, updatedAt: row.updatedAt.toISOString() } : null })
})

opsRouter.post('/my-signature', async (req, res) => {
  const employee = await activeOwnNurse(req.user!)
  if (!employee) return deny(res, 'An active nurse account linked to an employee is required.', 403)
  const parsed = z.object({ image: z.string().min(1).max(350000), method: z.enum(['pen', 'upload']), expectedUpdatedAt: z.string().optional(), reason: z.string().trim().max(500).default('') }).strict().safeParse(req.body)
  if (!parsed.success) return deny(res, 'Enter valid signature details.', 400)
  const form = parsed.data
  let signature: ReturnType<typeof readSignature>
  try { signature = readSignature(form.image, form.method) } catch { return deny(res, 'Choose a valid signature.', 400) }
  if (!signature) return deny(res, 'Choose a valid signature.', 400)
  const existing = await prisma.staffSignature.findFirst({ where: { kind: 'Nurse', employeeId: employee.id } })
  if (existing && !existing.active) return deny(res, 'Your saved signature is disabled. Contact an administrator.', 409)
  if (existing && (!form.reason || !form.expectedUpdatedAt || form.expectedUpdatedAt !== existing.updatedAt.toISOString())) return deny(res, 'Enter a reason and reload if the signature changed.', 409)
  if (!existing && form.expectedUpdatedAt) return deny(res, 'Signature changed. Reload and try again.', 409)
  try {
    const saved = await prisma.$transaction(async tx => {
      let row
      if (existing) {
        const result = await tx.staffSignature.updateMany({ where: { id: existing.id, employeeId: employee.id, kind: 'Nurse', active: true, updatedAt: existing.updatedAt }, data: { name: employee.name, image: signature!.image, method: signature!.method } })
        if (!result.count) throw new Error('Signature changed. Reload and try again.')
        row = await tx.staffSignature.findUniqueOrThrow({ where: { id: existing.id } })
      } else row = await tx.staffSignature.create({ data: { kind: 'Nurse', employeeId: employee.id, name: employee.name, image: signature!.image, method: signature!.method, active: true } })
      await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (Nurse)', module: 'Signature', action: existing ? 'Own signature updated' : 'Own signature created', record: employee.name, branch: employee.branch, oldValue: existing ? 'Active' : '', newValue: existing ? 'Active · ' + form.reason : 'Nurse', time: clinicDate(), device: req.userAgent } })
      return row
    })
    return res.json({ name: employee.name, branch: employee.branch, signature: { image: saved.image, method: saved.method, active: saved.active, updatedAt: saved.updatedAt.toISOString() } })
  } catch (err) {
    if ((err instanceof Error && err.message.startsWith('Signature changed')) || (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002')) return deny(res, 'Signature changed. Reload and try again.', 409)
    throw err
  }
})

opsRouter.get('/staff-signatures', requireAny('employees','exposure','treatments','notes'), async (req, res) => {
  const user=req.user!, admin=PEOPLE_ADMINS.includes(user.role as typeof PEOPLE_ADMINS[number])
  const rows=await prisma.staffSignature.findMany({where:admin?{}:{active:true},orderBy:{name:'asc'}})
  const duty=process.env.TEMPORARY_BRANCH_ENABLED==='true'?new Map((await nursesByDuty(prisma)).map(n=>[n.id,n.dutyBranch])):null
  const employees=await prisma.employee.findMany({where:{id:{in:rows.flatMap(r=>r.employeeId?[r.employeeId]:[])},...(admin?{}:{role:'Nurse',status:'Active',...(!duty&&!user.allBranches?{branch:user.branchName||''}:{})})},select:{id:true,name:true,branch:true,role:true,status:true}})
  const byId=new Map(employees.map(e=>[e.id,e]))
  return res.json(rows.filter(r=>r.kind==='Doctor'||(r.employeeId&&byId.has(r.employeeId)&&(admin||!duty||duty.get(r.employeeId)===user.branchName))).map(r=>({id:r.id,kind:r.kind,name:r.employeeId?byId.get(r.employeeId)?.name||r.name:r.name,employeeId:r.employeeId,branch:r.employeeId?(duty?.has(r.employeeId)?duty.get(r.employeeId):byId.get(r.employeeId)?.branch)||'':'',image:r.image,method:r.method,active:r.active&&(!r.employeeId||(byId.get(r.employeeId)?.status==='Active'&&byId.get(r.employeeId)?.role==='Nurse')),updatedAt:r.updatedAt.toISOString()})))
})
opsRouter.post('/staff-signatures', requirePage('employees'), async (req,res)=>{
  if(!PEOPLE_ADMINS.includes(req.user!.role as typeof PEOPLE_ADMINS[number]))return deny(res,'This role cannot manage saved signatures')
  const p=z.object({id:z.string().optional(),kind:z.enum(['Doctor','Nurse']),name:z.string().trim().max(150).default(''),employeeId:z.string().nullish(),image:z.string().min(1).max(350000),method:z.enum(['pen','upload']),active:z.boolean().default(true),reason:z.string().trim().max(500).default(''),expectedUpdatedAt:z.string().optional(),correctDoctorName:z.boolean().optional()}).safeParse(req.body)
  if(!p.success)return deny(res,'Enter valid signer and signature details.',400)
  const f=p.data; let signature:ReturnType<typeof readSignature>
  try{signature=readSignature(f.image,f.method)}catch{return deny(res,'Choose a valid signature.',400)}
  if(!signature)return deny(res,'Choose a valid signature.',400)
  const emp=f.kind==='Nurse'&&f.employeeId?await prisma.employee.findUnique({where:{id:f.employeeId}}):null
  if(f.kind==='Nurse'&&(!emp||emp.role!=='Nurse'||emp.status!=='Active'))return deny(res,'Select an active Nurse employee.',400)
  const name=emp?.name||f.name;if(!name)return deny(res,'Enter the doctor name.',400)
  const old=f.id?await prisma.staffSignature.findUnique({where:{id:f.id}}):null
  if(f.id&&!old)return deny(res,'Signer not found.',404)
  if(old&&(old.kind!==f.kind||(old.employeeId||'')!==(emp?.id||'')||(!emp&&old.name!==name&&!f.correctDoctorName)))return deny(res,'The signer identity cannot be changed.',409)
  if(old&&(!f.reason||!f.expectedUpdatedAt||old.updatedAt.toISOString()!==f.expectedUpdatedAt))return deny(res,'Enter a reason and reload if the signature changed.',409)
  if(f.correctDoctorName&&(!old||old.kind!=='Doctor'||!old.active||old.name===name||f.image!==old.image||f.method!==old.method||!f.active))return deny(res,'Correct only the name of an active doctor signature.',400)
  if(!old&&await prisma.staffSignature.findFirst({where:f.kind==='Nurse'?{kind:'Nurse',employeeId:emp!.id}:{kind:'Doctor',name:{equals:name,mode:'insensitive'}}}))return deny(res,'This signer already has a saved signature.',409)
  try{
    const saved=await prisma.$transaction(async tx=>{
      let row
      if(old&&f.correctDoctorName){
        const duplicate=await tx.staffSignature.findFirst({where:{kind:'Doctor',name:{equals:name,mode:'insensitive'},id:{not:old.id}}})
        if(duplicate)throw new Error('Signature changed: the corrected name already exists.')
        const retired=await tx.staffSignature.updateMany({where:{id:old.id,updatedAt:old.updatedAt,active:true},data:{active:false}})
        if(!retired.count)throw new Error('Signature changed. Reload and try again.')
        row=await tx.staffSignature.create({data:{kind:'Doctor',name,image:old.image,method:old.method,active:true}})
        await tx.auditLog.create({data:{userId:req.user!.id,userName:req.user!.name+' ('+req.user!.role+')',module:'Signature',action:'Doctor signature name corrected',record:old.id+' → '+row.id,branch:'All branches',oldValue:old.name,newValue:row.name+' · '+f.reason,time:clinicDate(),device:req.userAgent}})
        return row
      }
      if(old){const changed=await tx.staffSignature.updateMany({where:{id:old.id,updatedAt:old.updatedAt},data:{name,image:signature!.image,method:signature!.method,active:f.active}});if(!changed.count)throw new Error('Signature changed. Reload and try again.');row=await tx.staffSignature.findUniqueOrThrow({where:{id:old.id}})}
      else row=await tx.staffSignature.create({data:{kind:f.kind,name,employeeId:emp?.id||null,image:signature!.image,method:signature!.method,active:f.active}})
      await tx.auditLog.create({data:{userId:req.user!.id,userName:req.user!.name+' ('+req.user!.role+')',module:'Signature',action:old?'Saved staff signature updated':'Saved staff signature created',record:name,branch:emp?.branch||'All branches',oldValue:old?(old.active?'Active':'Disabled'):'',newValue:old?(f.active?'Active':'Disabled')+' · '+f.reason:f.kind,time:clinicDate(),device:req.userAgent}})
      return row
    });return res.json({id:saved.id,kind:saved.kind,name:saved.name,employeeId:saved.employeeId,image:saved.image,method:saved.method,active:saved.active,updatedAt:saved.updatedAt.toISOString()})
  }catch(err){if(err instanceof Error&&err.message.startsWith('Signature changed'))return deny(res,err.message,409);throw err}
})

const employeeSchema = z.object({
  name: z.string().trim().min(1),
  referenceNumber: z.string().trim().max(100).optional(),
  email: z.string().trim().min(1),
  password: z.string().min(8, 'Password must contain at least 8 characters.'),
  branch: z.string().min(1),
  position: z.string().trim().min(1).optional().default('Clinic Staff'),
  role: z.enum(STAFF_ROLES),
  employmentClassification: z.enum(['', 'Regular', 'Probationary']).optional(),
  workArrangement: z.enum(['', 'Full-time', 'Part-time']).optional(),
  rate: z.coerce.number().positive(),
  hours: z.coerce.number().positive().optional().default(8),
  shift: z.enum(['Morning Shift', 'Morning/Night', 'Night Shift']).optional().default('Morning Shift'),
  status: z.enum(['Active', 'Inactive']).optional().default('Active'),
  officer: z.boolean().optional().default(false),
  payroll: z.boolean().optional().default(true),
  benefits: z.boolean().optional().default(true)
})

opsRouter.post('/employees', requirePage('employees'), async (req, res) => {
  if (!PEOPLE_ADMINS.includes(req.user!.role as typeof PEOPLE_ADMINS[number])) return deny(res, 'This role cannot access this module')
  const parsed = employeeSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, parsed.error.issues[0]?.message || 'Name, email, and password are required', 400)
  const form = parsed.data
  if (!req.user!.allBranches && form.branch !== req.user!.branchName) return deny(res, 'This is not your branch')
  const branchRow = await assertBranch(form.branch)
  if (form.shift === 'Night Shift' && !await branchNightAt(prisma,branchRow,clinicDate())) {
    return deny(res, form.branch + ' is not configured for night duty', 400)
  }
  const { email: loginEmail, password, ...empFields } = form
  const email = loginEmail.trim().toUpperCase()
  const exists = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } })
  if (exists) return deny(res, 'Username or email is already in use', 409)
  const all = ALL_BRANCH_ROLES.includes(form.role)
  const branchName = all ? null : form.branch
  const empId = await nextId(prisma.employee, 'EMP-', 3)
  const passwordHash = await hashPassword(password)
  const created = await prisma.$transaction(async tx => {
    const emp = await tx.employee.create({ data: { id: empId, ...empFields } })
    const user = await tx.user.create({
      data: {
        name: emp.name,
        email,
        passwordHash,
        role: emp.role,
        branchName,
        employeeId: emp.id,
        status: emp.status
      }
    })
    return { emp, user }
  })
  await audit(req, { module: 'Employees', action: 'Employee added with login', record: created.emp.name + ' · ' + email, branch: created.emp.branch })
  res.json({
    ...employeeClient({ ...created.emp, users: [{ email }] }),
    user: userClient(created.user)
  })
})

const userSchema = z.object({
  name: z.string().trim().min(1),
  email: z.string().trim().min(1),
  password: z.string().min(8, 'Password must contain at least 8 characters.'),
  role: z.enum(ROLES),
  branch: z.string().optional().default('Guimba'),
  employee: z.string().trim().optional().default('')
})

opsRouter.post('/users', requirePage('users'), async (req, res) => {
  const parsed = userSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, parsed.error.issues[0]?.message || 'Name and email are required', 400)
  const form = parsed.data
  const email = form.email.trim().toUpperCase()
  const exists = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } })
  if (exists) return deny(res, 'Username or email is already in use', 409)
  const all = ALL_BRANCH_ROLES.includes(form.role)
  const branchName = all || form.branch === 'All branches' ? null : form.branch
  if (!all) {
    if (!branchName) return deny(res, 'Branch is required for this role', 400)
    await assertBranch(branchName)
  }
  const isSuper = form.role === 'Superadmin'
  if (!isSuper && !form.employee) return deny(res, 'Linked employee is required', 400)
  let emp: Employee | null = null
  if (form.employee) {
    emp = await prisma.employee.findUnique({ where: { id: form.employee } })
    if (!emp) return deny(res, 'Linked employee not found', 400)
    if (!all && emp.branch !== branchName) return deny(res, 'Linked employee must belong to ' + branchName, 400)
  }
  const created = await prisma.user.create({
    data: {
      name: form.name,
      email,
      passwordHash: await hashPassword(form.password),
      role: form.role,
      branchName: all ? null : branchName,
      employeeId: isSuper ? null : emp?.id || null,
      status: 'Active'
    }
  })
  await audit(req, { module: 'Users', action: 'User account created', record: created.email, branch: branchName || req.user!.branchName || 'Guimba' })
  res.json(userClient(created))
})

function summarizeDiff(before: Record<string, string>, after: Record<string, string>) {
  const changed = Object.keys(after).filter(k => (before[k] || '') !== (after[k] || ''))
  if (!changed.length) return null
  return {
    oldValue: changed.map(k => k + ': ' + (before[k] || '—')).join(' · '),
    newValue: changed.map(k => k + ': ' + (after[k] || '—')).join(' · ')
  }
}

async function lastActiveSuperadmin(exceptId?: string) {
  return prisma.user.count({
    where: { role: 'Superadmin', status: 'Active', ...(exceptId ? { id: { not: exceptId } } : {}) }
  })
}

const employeePatchSchema = employeeSchema.extend({
  password: z.string().min(8, 'Password must contain at least 8 characters.').optional().or(z.literal(''))
})

opsRouter.patch('/employees/:id', requirePage('employees'), async (req, res) => {
  if (!PEOPLE_ADMINS.includes(req.user!.role as typeof PEOPLE_ADMINS[number])) return deny(res, 'This role cannot access this module')
  const existing = await prisma.employee.findUnique({
    where: { id: req.params.id },
    include: { users: true, payrollEligibilityHistory: true }
  })
  if (!existing) return deny(res, 'Employee not found', 404)
  const parsed = employeePatchSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, parsed.error.issues[0]?.message || 'Invalid employee update', 400)
  const form = parsed.data
  if (!req.user!.allBranches && form.branch !== req.user!.branchName) return deny(res, 'This is not your branch')
  const branchRow = await assertBranch(form.branch)
  if (form.shift === 'Night Shift' && !await branchNightAt(prisma,branchRow,clinicDate())) {
    return deny(res, form.branch + ' is not configured for night duty', 400)
  }
  const email = form.email.trim().toUpperCase()
  const primary = existing.users.find(u => u.role === existing.role) || existing.users[0]
  if (primary && email !== primary.email) {
    const taken = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' }, id: { not: primary.id } } })
    if (taken) return deny(res, 'Username or email is already in use', 409)
  }
  const password = typeof form.password === 'string' ? form.password.trim() : ''
  const updated = await prisma.$transaction(async tx => {
    if (form.payroll !== existing.payroll) {
      const currentPeriod = currentPayrollPeriod(clinicDate())
      const effectivePeriod = nextPayrollPeriod(clinicDate())
      const currentEligible = payrollEligibleForPeriod(existing, currentPeriod)
      if (form.payroll === currentEligible) {
        await tx.payrollEligibilityChange.deleteMany({ where: { employeeId: existing.id, effectivePeriod } })
      } else {
        await tx.payrollEligibilityChange.upsert({
          where: { employeeId_effectivePeriod: { employeeId: existing.id, effectivePeriod } },
          create: { employeeId: existing.id, effectivePeriod, previousEligible: currentEligible, eligible: form.payroll },
          update: { eligible: form.payroll }
        })
      }
    }
    const emp = await tx.employee.update({
      where: { id: existing.id },
      data: {
        name: form.name,
        referenceNumber: form.referenceNumber ?? existing.referenceNumber,
        branch: form.branch,
        position: form.position,
        role: form.role,
        employmentClassification: form.employmentClassification ?? existing.employmentClassification,
        workArrangement: form.workArrangement ?? existing.workArrangement,
        rate: form.rate,
        hours: form.hours,
        shift: form.shift,
        status: form.status,
        officer: form.officer,
        payroll: form.payroll,
        benefits: form.benefits
      }
    })
    for (const u of existing.users) {
      const isPrimary = primary && u.id === primary.id
      await tx.user.update({
        where: { id: u.id },
        data: {
          name: form.name,
          email: isPrimary ? email : u.email,
          role: u.role === existing.role ? form.role : u.role,
          branchName: ALL_BRANCH_ROLES.includes(u.role === existing.role ? form.role : u.role) ? null : form.branch,
          status: form.status,
          ...(isPrimary && password ? { passwordHash: await hashPassword(password) } : {})
        }
      })
    }
    if ((form.status === 'Inactive' || password) && existing.users.length) {
      await tx.session.deleteMany({ where: { userId: { in: existing.users.map(u => u.id) } } })
    }
    return tx.employee.findUniqueOrThrow({ where: { id: emp.id }, include: { users: true, payrollEligibilityHistory: true } })
  })
  const before = {
    Name: existing.name,
    'Reference number': existing.referenceNumber,
    Email: primary?.email || '',
    Branch: existing.branch,
    Position: existing.position,
    Role: existing.role,
    'Employment classification': existing.employmentClassification,
    'Work arrangement': existing.workArrangement,
    Rate: String(existing.rate),
    Hours: String(existing.hours),
    Shift: existing.shift,
    Status: existing.status,
    Officer: existing.officer ? 'Yes' : 'No',
    Payroll: existing.payroll ? 'Yes' : 'No',
    Benefits: existing.benefits ? 'Yes' : 'No'
  }
  const after = {
    Name: form.name,
    'Reference number': form.referenceNumber ?? existing.referenceNumber,
    Email: email,
    Branch: form.branch,
    Position: form.position,
    Role: form.role,
    'Employment classification': form.employmentClassification ?? existing.employmentClassification,
    'Work arrangement': form.workArrangement ?? existing.workArrangement,
    Rate: String(form.rate),
    Hours: String(form.hours),
    Shift: form.shift,
    Status: form.status,
    Officer: form.officer ? 'Yes' : 'No',
    Payroll: form.payroll ? 'Yes' : 'No',
    Benefits: form.benefits ? 'Yes' : 'No',
    ...(password ? { Password: 'Reset' } : {})
  }
  const diff = summarizeDiff(before, { ...after, ...(password ? { Password: '••••' } : {}) })
  if (diff || password) {
    await audit(req, {
      module: 'Employees',
      action: 'Employee record updated',
      record: updated.name + ' · ' + updated.id,
      branch: updated.branch,
      oldValue: diff?.oldValue || (password ? 'Password: ••••' : '—'),
      newValue: password && diff ? diff.newValue.replace('Password: ••••', 'Password: Reset') : (diff?.newValue || 'Password: Reset')
    })
  }
  const users = updated.users
  res.json({
    ...employeeClient({ ...updated, users }),
    user: users[0] ? userClient(users[0]) : undefined,
    users: users.map(userClient)
  })
})

const userPatchSchema = userSchema.extend({
  password: z.string().min(8, 'Password must contain at least 8 characters.').optional().or(z.literal('')),
  status: z.enum(['Active', 'Inactive']).optional().default('Active')
})

opsRouter.patch('/users/:id', requirePage('users'), async (req, res) => {
  const existing = await prisma.user.findUnique({ where: { id: req.params.id } })
  if (!existing) return deny(res, 'User account not found', 404)
  const parsed = userPatchSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, parsed.error.issues[0]?.message || 'Invalid user update', 400)
  const form = parsed.data
  const email = form.email.trim().toUpperCase()
  if (email !== existing.email) {
    const taken = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' }, id: { not: existing.id } } })
    if (taken) return deny(res, 'Username or email is already in use', 409)
  }
  const leavingSuper = existing.role === 'Superadmin' && existing.status === 'Active' && (form.role !== 'Superadmin' || form.status === 'Inactive')
  if (leavingSuper && (await lastActiveSuperadmin(existing.id)) < 1) {
    return deny(res, 'The last Superadmin account cannot be deactivated or reassigned', 400)
  }
  const all = ALL_BRANCH_ROLES.includes(form.role)
  const branchName = all || form.branch === 'All branches' ? null : form.branch
  const isSuper = form.role === 'Superadmin'
  if (!isSuper && !form.employee) return deny(res, 'Linked employee is required', 400)
  if (!all && !isSuper) {
    if (!branchName) return deny(res, 'Branch is required for this role', 400)
    await assertBranch(branchName)
  }
  let emp: Employee | null = null
  if (!isSuper && form.employee) {
    emp = await prisma.employee.findUnique({ where: { id: form.employee } })
    if (!emp) return deny(res, 'Linked employee not found', 400)
    if (!all && emp.branch !== branchName) return deny(res, 'Linked employee must belong to ' + branchName, 400)
  }
  const password = typeof form.password === 'string' ? form.password.trim() : ''
  const updated = await prisma.$transaction(async tx => {
    const result = await tx.user.update({
    where: { id: existing.id },
    data: {
      name: form.name,
      email,
      role: form.role,
      branchName: all ? null : branchName,
      employeeId: isSuper ? null : emp?.id || null,
      status: form.status,
      ...(password ? { passwordHash: await hashPassword(password) } : {})
    }
    })
    if (form.status === 'Inactive' || password) await tx.session.deleteMany({ where: { userId: result.id } })
    return result
  })
  const before = {
    Name: existing.name,
    Email: existing.email,
    Role: existing.role,
    Branch: existing.branchName || 'All branches',
    Employee: existing.employeeId || '—',
    Status: existing.status
  }
  const after = {
    Name: updated.name,
    Email: updated.email,
    Role: updated.role,
    Branch: updated.branchName || 'All branches',
    Employee: updated.employeeId || '—',
    Status: updated.status,
    ...(password ? { Password: 'Reset' } : {})
  }
  const diff = summarizeDiff(before, { ...after, ...(password ? { Password: '••••' } : {}) })
  if (diff || password) {
    await audit(req, {
      module: 'Users',
      action: 'User account updated',
      record: updated.email,
      branch: updated.branchName || req.user!.branchName || 'Guimba',
      oldValue: diff?.oldValue || (password ? 'Password: ••••' : '—'),
      newValue: password && diff ? diff.newValue.replace('Password: ••••', 'Password: Reset') : (diff?.newValue || 'Password: Reset')
    })
  }
  res.json(userClient(updated))
})

const branchSchema = z.object({
  contact: z.string().optional(),
  hours: z.string().optional(),
  address: z.string().optional(),
  status: z.enum(['Active', 'Inactive']).optional(),
  accreditation: z.enum(['Accredited', 'Not accredited']).optional(),
  morning: z.boolean().optional(),
  night: z.boolean().optional(),
  schedule: z.unknown().optional()
})

const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const branchScheduleSchema = z.object({
  effectiveFrom: dateStr, morningStart: timeOfDay, morningEnd: timeOfDay,
  nurseStart: timeOfDay, nurseEnd: timeOfDay,
  nightEnabled: z.boolean(), nightStart: timeOfDay.nullable(), nightEnd: timeOfDay.nullable()
}).strict()

opsRouter.get('/branches/:name/schedules', requirePage('branches'), async (req, res) => {
  if (!await prisma.branch.findUnique({ where: { name: req.params.name } })) return deny(res, 'Unknown branch', 404)
  return res.json(await prisma.branchSchedule.findMany({ where: { branchName: req.params.name }, orderBy: { effectiveFrom: 'desc' } }))
})

opsRouter.post('/branches/:name/schedules', requirePage('branches'), async (req, res) => {
  const branch = await prisma.branch.findUnique({ where: { name: req.params.name } })
  if (!branch) return deny(res, 'Unknown branch', 404)
  const parsed = branchScheduleSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Enter valid schedule times.', 400)
  const f = parsed.data
  const parsedDate = new Date(f.effectiveFrom + 'T00:00:00Z')
  if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== f.effectiveFrom) return deny(res, 'Choose a valid effective date.', 400)
  if (f.effectiveFrom <= clinicDate()) return deny(res, 'Choose an effective date after today.', 400)
  if (f.morningStart >= f.morningEnd || f.nurseStart >= f.nurseEnd || (f.nightEnabled && (!f.nightStart || !f.nightEnd || f.nightStart >= f.nightEnd))) return deny(res, 'End time must be after start time on the same day.', 400)
  if (!f.nightEnabled && (f.nightStart || f.nightEnd)) return deny(res, 'Remove night times when night duty is disabled.', 400)
  try {
    const result = await prisma.$transaction(async tx => {
      const row = await tx.branchSchedule.create({ data: { ...f, branchName: branch.name } })
      await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name, module: 'Admin', action: 'Branch schedule added', record: branch.name, branch: branch.name, newValue: 'Effective ' + f.effectiveFrom, time: clinicDate(), device: req.userAgent } })
      return row
    })
    return res.json(result)
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002') return deny(res, 'A schedule already exists for this date.', 409)
    throw err
  }
})

opsRouter.patch('/branches/:name', requirePage('branches'), async (req, res) => {
  const existing = await prisma.branch.findUnique({ where: { name: req.params.name } })
  if (!existing) return deny(res, 'Unknown branch', 404)
  const parsed = branchSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Invalid branch update', 400)
  const { schedule, ...branchData } = parsed.data
  let newSchedule: z.infer<typeof branchScheduleSchema> | undefined
  if (schedule !== undefined) {
    const checked = branchScheduleSchema.safeParse(schedule)
    if (!checked.success) return deny(res, 'Enter valid schedule times.', 400)
    newSchedule = checked.data
    const d = new Date(newSchedule.effectiveFrom + 'T00:00:00Z')
    if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== newSchedule.effectiveFrom || newSchedule.effectiveFrom <= clinicDate()) return deny(res, 'Choose a valid effective date after today.', 400)
    if (newSchedule.morningStart >= newSchedule.morningEnd || newSchedule.nurseStart >= newSchedule.nurseEnd || (newSchedule.nightEnabled && (!newSchedule.nightStart || !newSchedule.nightEnd || newSchedule.nightStart >= newSchedule.nightEnd)) || (!newSchedule.nightEnabled && (newSchedule.nightStart || newSchedule.nightEnd))) return deny(res, 'Enter valid same-day shift times.', 400)
    if (process.env.TEMPORARY_BRANCH_ENABLED !== 'true' && branchData.night !== undefined && branchData.night !== newSchedule.nightEnabled) return deny(res, 'Night duty settings must match.', 400)
  }
  if (process.env.TEMPORARY_BRANCH_ENABLED === 'true') delete branchData.night
  try {
    const updated = await prisma.$transaction(async tx => {
      const row = await tx.branch.update({ where: { name: existing.name }, data: branchData })
      if (newSchedule) await tx.branchSchedule.create({ data: { ...newSchedule, branchName: existing.name } })
      await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name, module: 'Admin', action: 'Branch configuration updated', record: row.name, branch: row.name, newValue: newSchedule ? 'Schedule effective ' + newSchedule.effectiveFrom : 'Branch details updated', time: clinicDate(), device: req.userAgent } })
      return row
    })
    const activeSchedule = process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? await prisma.branchSchedule.findFirst({where:{branchName:updated.name,effectiveFrom:{lte:clinicDate()}},orderBy:{effectiveFrom:'desc'}}) : null
    res.json({...branchClient(updated),...(process.env.TEMPORARY_BRANCH_ENABLED==='true'?{night:activeSchedule?.nightEnabled??updated.night}:{})})
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002') return deny(res, 'A schedule already exists for this date. No changes were saved.', 409)
    throw err
  }
})

// The unique user/date constraint decides simultaneous first punches.
async function createAttendance(args: { data: Prisma.AttendanceUncheckedCreateInput }) {
  try {
    return await prisma.attendance.create(args)
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') return null
    throw error
  }
}

opsRouter.post('/attendance/in', requirePage('attendance'), async (req, res) => {
  const user = req.user!
  const instant = new Date(), date = clinicDate(instant), at = clinicTime(instant)
  if (NO_CLOCK_ROLES.includes(user.role)) return deny(res, 'Superadmin does not Time In')
  const existing = await prisma.attendance.findUnique({ where: { userId_date: { userId: user.id, date } } })
  if (existing?.clockIn) return deny(res, 'Time In already recorded', 409)
  if (existing?.nightClockIn) return deny(res, 'Morning Time In cannot start after night duty.', 409)
  const dutyEmployee = user.employeeId ? await prisma.employee.findUnique({ where: { id: user.employeeId } }) : null
  const duty = dutyEmployee?.branch || null
  const where = String(req.body.branch || duty || user.branchName || 'Guimba')
  if (process.env.TEMPORARY_BRANCH_ENABLED !== 'true' && !user.allBranches && where !== user.branchName) return deny(res, 'This is not your branch')
  const dutyBranch = await assertBranch(where)
  if (process.env.TEMPORARY_BRANCH_ENABLED === 'true' && (dutyBranch.status !== 'Active' || !dutyBranch.morning)) return deny(res, 'Morning duty is not available at this branch.', 400)
  const row = existing
    ? await prisma.attendance.updateMany({ where: { id: existing.id, clockIn: '', nightClockIn: '' }, data: { clockIn: at, branch: where, homeBranchAtMorning: duty || user.homeBranchName || user.branchName, roleAtMorning: dutyEmployee?.role || user.role, rateAtMorning: dutyEmployee?.rate ?? null, officerAtMorning: dutyEmployee?.officer ?? null, benefitsAtMorning: dutyEmployee?.benefits ?? null, source: 'Time In button', device: 'Branch workstation' } }).then(result => result.count ? prisma.attendance.findUniqueOrThrow({ where: { id: existing.id } }) : null)
    : await createAttendance({
      data: {
        id: 'ATT-' + randomUUID(),
        userId: user.id,
        date,
        clockIn: at,
        clockOut: '',
        source: 'Time In button',
        branch: where,
        homeBranchAtMorning: duty || user.homeBranchName || user.branchName,
        roleAtMorning: dutyEmployee?.role || user.role,
        rateAtMorning: dutyEmployee?.rate ?? null,
        officerAtMorning: dutyEmployee?.officer ?? null,
        benefitsAtMorning: dutyEmployee?.benefits ?? null,
        device: 'Branch workstation'
      }
    })
  if (!row) return deny(res, 'Attendance changed. Refresh to check your Time In.', 409)
  await audit(req, { module: 'Attendance', action: 'Time In recorded at ' + at + ' · ' + where, record: user.name, branch: where })
  res.json(attendanceClient({ ...row, user: { employeeId: user.employeeId, name: user.name } }))
})

opsRouter.post('/attendance/out', requirePage('attendance'), async (req, res) => {
  const user = req.user!
  const instant = new Date(), date = clinicDate(instant), at = clinicTime(instant)
  if (NO_CLOCK_ROLES.includes(user.role)) return deny(res, 'Superadmin does not Time Out')
  const existing = await prisma.attendance.findUnique({ where: { userId_date: { userId: user.id, date } } })
  if (!existing?.clockIn) return deny(res, 'Time In first', 409)
  if (existing.clockOut) return deny(res, 'Time Out already recorded', 409)
  const changed = await prisma.attendance.updateMany({
    where: { id: existing.id, clockIn: existing.clockIn, clockOut: '' }, data: { clockOut: at }
  })
  if (!changed.count) return deny(res, 'Attendance changed. Refresh to check your Time Out.', 409)
  const row = await prisma.attendance.findUniqueOrThrow({ where: { id: existing.id } })
  await audit(req, { module: 'Attendance', action: 'Time Out recorded at ' + at, record: user.name, branch: existing.branch })
  res.json(attendanceClient({ ...row, user: { employeeId: user.employeeId, name: user.name } }))
})

// A second pair of clock stamps is reserved for night duty at the two branches.
opsRouter.post('/attendance/night/in', requirePage('attendance'), async (req, res) => {
  const user = req.user!, instant = new Date(), date = clinicDate(instant), at = clinicTime(instant)
  if (NO_CLOCK_ROLES.includes(user.role) || !user.employeeId) return deny(res, 'An employee login is required.', 400)
  const emp = await prisma.employee.findUnique({ where: { id: user.employeeId } })
  if (!emp) return deny(res, 'An employee record is required.', 403)
  const dutyBranchName = process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? String(req.body.branch || emp.branch) : emp.branch
  const dutyBranch = await assertBranch(dutyBranchName)
  const dutySchedule = process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? await prisma.branchSchedule.findFirst({where:{branchName:dutyBranchName,effectiveFrom:{lte:date}},orderBy:{effectiveFrom:'desc'}}) : null
  if (process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? (dutyBranch.status !== 'Active' || !(dutySchedule?.nightEnabled ?? dutyBranch.night)) : !['Guimba', 'Cabanatuan'].includes(emp.branch)) return deny(res, 'Night duty is not available at this branch.', 403)
  if (process.env.TEMPORARY_BRANCH_ENABLED !== 'true' && !user.allBranches && emp.branch !== user.branchName) return deny(res, 'This is not your branch.', 403)
  const existing = await prisma.attendance.findUnique({ where: { userId_date: { userId: user.id, date } } })
  if (existing?.nightClockIn) return deny(res, 'Night Time In already recorded.', 409)
  if (existing?.clockIn && !existing.clockOut) return deny(res, 'Time Out of the morning shift first.', 409)
  if (existing?.clockOut && existing.clockOut > at) return deny(res, 'Night Time In cannot precede morning Time Out.', 409)
  const row = existing
    ? await prisma.attendance.updateMany({ where: { id: existing.id, nightClockIn: '', nightClockOut: '', ...(existing.clockIn ? { clockOut: existing.clockOut } : { clockIn: '' }) }, data: { nightClockIn: at, nightBranch: dutyBranchName, homeBranchAtNight: emp.branch, roleAtNight: emp.role, rateAtNight: emp.rate, officerAtNight: emp.officer, benefitsAtNight: emp.benefits } }).then(async result => result.count ? prisma.attendance.findUniqueOrThrow({ where: { id: existing.id } }) : null)
    : await createAttendance({ data: { id: 'ATT-' + randomUUID(), userId: user.id, date, branch: dutyBranchName, nightBranch: dutyBranchName, homeBranchAtNight: emp.branch, roleAtNight: emp.role, rateAtNight: emp.rate, officerAtNight: emp.officer, benefitsAtNight: emp.benefits, nightClockIn: at, source: 'Time In button', device: 'Branch workstation' } })
  if (!row) return deny(res, 'Attendance changed. Reload and try again.', 409)
  await audit(req, { module: 'Attendance', action: 'Night Time In recorded at ' + at, record: user.name, branch: dutyBranchName })
  return res.json(attendanceClient({ ...row, user: { employeeId: user.employeeId, name: user.name } }))
})

opsRouter.post('/attendance/night/out', requirePage('attendance'), async (req, res) => {
  const user = req.user!, instant = new Date(), date = clinicDate(instant), at = clinicTime(instant)
  if (NO_CLOCK_ROLES.includes(user.role)) return deny(res, 'Superadmin does not Time Out', 400)
  const existing = await prisma.attendance.findUnique({ where: { userId_date: { userId: user.id, date } } })
  if (!existing?.nightClockIn) return deny(res, 'Night Time In first.', 409)
  if (existing.nightClockOut) return deny(res, 'Night Time Out already recorded.', 409)
  const nightBranch = process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? (existing.nightBranch || existing.branch) : existing.branch
  if (!user.allBranches && nightBranch !== user.branchName) return deny(res, 'This is not your branch.', 403)
  if (at <= existing.nightClockIn) return deny(res, 'Night Time Out must be after Time In.', 409)
  const changed = await prisma.attendance.updateMany({ where: { id: existing.id, nightClockIn: existing.nightClockIn, nightClockOut: '' }, data: { nightClockOut: at } })
  if (!changed.count) return deny(res, 'Attendance changed. Reload and try again.', 409)
  const row = await prisma.attendance.findUniqueOrThrow({ where: { id: existing.id } })
  await audit(req, { module: 'Attendance', action: 'Night Time Out recorded at ' + at, record: user.name, branch: row.branch })
  return res.json(attendanceClient({ ...row, user: { employeeId: user.employeeId, name: user.name } }))
})

const overtimeFileSchema = z.object({
  hours: z.coerce.number().finite().positive().max(24),
  reason: z.string().trim().min(1).max(500),
  shift: z.enum(['morning', 'night']).default('morning'),
  date: dateStr.optional()
})

opsRouter.post('/attendance/overtime', requirePage('attendance'), async (req, res) => {
  const user = req.user!
  if (NO_CLOCK_ROLES.includes(user.role) || !user.employeeId) return deny(res, 'Overtime is filed from an employee login')
  const parsed = overtimeFileSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Hours and a reason are required', 400)
  const emp = await prisma.employee.findUnique({ where: { id: user.employeeId } })
  if (!emp) return deny(res, 'Employee record is required to file overtime', 400)
  const date = parsed.data.date || clinicDate(), shift = parsed.data.shift
  if (date > clinicDate() || (shift === 'morning' && date !== clinicDate())) return deny(res, 'Select a valid attendance date.', 400)
  const attendance = await prisma.attendance.findUnique({ where: { userId_date: { userId: user.id, date } } })
  const clockOut = shift === 'night' ? attendance?.nightClockOut : attendance?.clockOut
  const clockIn = shift === 'night' ? attendance?.nightClockIn : attendance?.clockIn
  if (!attendance || !clockIn || !clockOut) return deny(res, 'Complete Time In and Time Out for this shift first.', 400)
  const dutyBranch = shift === 'night' ? (attendance.nightBranch || attendance.branch) : attendance.branch
  const schedule = process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? await prisma.branchSchedule.findFirst({ where:{branchName:dutyBranch,effectiveFrom:{lte:date}},orderBy:{effectiveFrom:'desc'} }) : null
  const dutyShift = shift === 'night' ? 'Night Shift' : (attendance.roleAtMorning ? 'Morning Shift' : emp.shift)
  const dutyRole = shift === 'night' ? (attendance.roleAtNight || emp.role) : (attendance.roleAtMorning || emp.role)
  const scheduledEnd = shift === 'night' ? (schedule?.nightEnd || '23:00') : ''
  const room = overtimeRoom(dutyRole, dutyShift, clockOut, dutyBranch, date, schedule)
  if (room <= 0) return deny(res, 'No overtime is available after the shift threshold.', 400)
  const newPolicy = date >= '2026-11-14' || (['Muñoz', 'Palayan'].includes(dutyBranch) && date >= '2026-11-11' && dutyShift !== 'Night Shift' && dutyShift !== 'NS')
  const hours = newPolicy ? Math.round(parsed.data.hours * 10000) / 10000 : Math.round(parsed.data.hours * 100) / 100
  if (hours > room + 0.00001) return deny(res, 'Overtime cannot exceed the eligible time (' + room + ' hours).', 400)
  const existing = await prisma.overtimeRequest.findUnique({ where: { employeeId_date_shift: { employeeId: emp.id, date, shift } } })
  const changedDuty = shift === 'night' && existing && (existing.attendanceId !== attendance.id || existing.dutyBranch !== dutyBranch || existing.clockOutAtRequest !== clockOut || existing.scheduledEndAtRequest !== scheduledEnd)
  if (existing && existing.status !== 'Pending' && !changedDuty) return deny(res, 'This request is already decided.', 409)
  const details = { hours, reason: parsed.data.reason, attendanceId: attendance.id, dutyBranch, clockOutAtRequest: clockOut, scheduledEndAtRequest: scheduledEnd }
  let saved
  if (existing) {
    const changed = await prisma.overtimeRequest.updateMany({ where: { id: existing.id, status: existing.status, updatedAt: existing.updatedAt }, data: { ...details, ...(changedDuty ? { status: 'Pending', decisionReason: '', by: '', decidedAt: null } : {}) } })
    if (!changed.count) return deny(res, 'The request changed. Reload and try again.', 409)
    saved = await prisma.overtimeRequest.findUniqueOrThrow({ where: { id: existing.id } })
  } else saved = await prisma.overtimeRequest.create({ data: { employeeId: emp.id, date, shift, ...details } })
  await audit(req, { module: 'Attendance', action: 'Overtime requested', record: emp.name + ' · ' + date + ' · ' + shift, branch: dutyBranch, newValue: hours + ' h · ' + parsed.data.reason })
  res.json(overtimeRequestClient(saved))
})

const overtimeDecideSchema = z.object({
  status: z.enum(['Approved', 'Rejected']),
  reason: z.string().trim().min(1)
})

opsRouter.post('/attendance/overtime/:id/decide', requirePage('payroll'), async (req, res) => {
  if (!PEOPLE_ADMINS.includes(req.user!.role as typeof PEOPLE_ADMINS[number])) return deny(res, 'This role cannot access this module')
  const parsed = overtimeDecideSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'A reason is required', 400)
  const row = await prisma.overtimeRequest.findUnique({ where: { id: String(req.params.id) } })
  if (!row) return deny(res, 'Overtime request not found', 404)
  if (row.status !== 'Pending') return deny(res, 'This overtime request has already been decided.', 409)
  if (row.shift === 'night') {
    const attendance = await prisma.attendance.findUnique({ where: { id: row.attendanceId }, include: { user: { select: { employeeId: true } } } })
    const dutyBranch = attendance?.nightBranch || attendance?.branch || ''
    const schedule = process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? await prisma.branchSchedule.findFirst({ where: { branchName: dutyBranch, effectiveFrom: { lte: row.date } }, orderBy: { effectiveFrom: 'desc' } }) : null
    if (!attendance || attendance.user.employeeId !== row.employeeId || attendance.date !== row.date || attendance.nightClockOut !== row.clockOutAtRequest || dutyBranch !== row.dutyBranch || (schedule?.nightEnd || '23:00') !== row.scheduledEndAtRequest) return deny(res, 'Attendance or schedule changed. Ask the employee to update the overtime request.', 409)
  }
  if (req.user!.employeeId && req.user!.employeeId === row.employeeId) return deny(res, 'You cannot approve your own overtime')
  const emp = await prisma.employee.findUnique({ where: { id: row.employeeId } })
  if (!emp) return deny(res, 'Employee not found', 400)
  if (!req.user!.allBranches && emp.branch !== req.user!.branchName) return deny(res, 'This is not your branch')
  const claimed = await prisma.overtimeRequest.updateMany({
    where: { id: row.id, status: 'Pending', updatedAt: row.updatedAt },
    data: { status: parsed.data.status, decisionReason: parsed.data.reason, by: req.user!.name + ' (' + req.user!.role + ')', decidedAt: new Date() }
  })
  if (!claimed.count) return deny(res, 'This overtime request changed. Reload and review it again.', 409)
  const saved = await prisma.overtimeRequest.findUniqueOrThrow({ where: { id: row.id } })
  await audit(req, { module: 'Payroll', action: 'Overtime ' + parsed.data.status.toLowerCase(), record: emp.name + ' · ' + row.date + ' · ' + row.shift, branch: row.dutyBranch || emp.branch, oldValue: row.status, newValue: parsed.data.status + ' · ' + parsed.data.reason })
  res.json(overtimeRequestClient(saved))
})

const correctSchema = z.object({
  date: dateStr,
  field: z.enum(['Time In', 'Time Out', 'Night Time In', 'Night Time Out']),
  updated: z.string().min(1),
  reason: z.string().trim().min(1),
  userId: z.string().optional()
})

const correctBranchSchema = z.object({
  userId: z.string().trim().min(1), date: dateStr, shift: z.enum(['morning', 'night']),
  branch: z.string().trim().min(1), expectedBranch: z.string().trim().min(1), reason: z.string().trim().min(1).max(500)
}).strict()

opsRouter.post('/attendance/correct-branch', requireAny('attendance'), async (req, res) => {
  if (process.env.TEMPORARY_BRANCH_ENABLED !== 'true') return deny(res, 'Branch correction is not available yet.', 403)
  if (!PEOPLE_ADMINS.includes(req.user!.role as typeof PEOPLE_ADMINS[number])) return deny(res, 'This role cannot correct attendance.', 403)
  const parsed = correctBranchSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Select a duty, branch and reason.', 400)
  const f = parsed.data
  const row = await prisma.attendance.findUnique({ where: { userId_date: { userId: f.userId, date: f.date } }, include: { user: { select: { employeeId: true, name: true } } } })
  if (!row || (f.shift === 'morning' ? !row.clockIn : !row.nightClockIn)) return deny(res, 'Duty record not found.', 404)
  const original = f.shift === 'morning' ? row.branch : row.nightBranch || row.branch
  if (!req.user!.allBranches && (req.user!.branchName !== original || req.user!.branchName !== f.branch)) return deny(res, 'This is not your branch.', 403)
  if (original !== f.expectedBranch) return deny(res, 'Attendance changed. Reload and try again.', 409)
  if (original === f.branch) return deny(res, 'Choose a different branch.', 400)
  const destination = await prisma.branch.findUnique({ where: { name: f.branch } })
  const destinationSchedule = f.shift === 'night' ? await prisma.branchSchedule.findFirst({where:{branchName:f.branch,effectiveFrom:{lte:f.date}},orderBy:{effectiveFrom:'desc'}}) : null
  if (!destination || destination.status !== 'Active' || (f.shift === 'night' ? !(destinationSchedule?.nightEnabled ?? destination.night) : !destination.morning)) return deny(res, 'The selected branch does not offer this duty.', 400)
  try {
    const saved = await prisma.$transaction(async tx => {
      const where = f.shift === 'morning' ? { id: row.id, branch: row.branch } : { id: row.id, nightBranch: row.nightBranch }
      const data = f.shift === 'morning' ? { branch: f.branch, corrected: true, reviewedBreakMinutes: null, breakReviewedAt: null, breakReviewedBy: null } : { nightBranch: f.branch, corrected: true }
      const changed = await tx.attendance.updateMany({ where, data })
      if (!changed.count) throw new Error('Attendance changed. Reload and try again.')
      const entry = await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Attendance', action: 'Attendance correction', record: f.date + ' · ' + (f.shift === 'morning' ? 'Morning branch' : 'Night branch') + ' · ' + row.user.name + (row.user.employeeId ? ' · [employee:' + row.user.employeeId + ']' : ''), oldValue: original, newValue: f.branch + ' · ' + f.reason, branch: f.branch, time: clinicDate() + ' · ' + clinicTime(), device: req.userAgent } })
      return { attendance: await tx.attendance.findUniqueOrThrow({ where: { id: row.id } }), entry }
    })
    return res.json({ attendance: attendanceClient({ ...saved.attendance, user: row.user }), correction: attendanceCorrectionClient(saved.entry) })
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Attendance changed')) return deny(res, err.message, 409)
    throw err
  }
})

const manualAttendanceSchema = z.object({
  userId: z.string().min(1), date: dateStr, branch: z.string().trim().min(1),
  shift: z.enum(['morning', 'night']), timeIn: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timeOut: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), reason: z.string().trim().min(1).max(500)
})
opsRouter.post('/attendance/manual', requirePage('attendance'), async (req, res) => {
  if (!PEOPLE_ADMINS.includes(req.user!.role as typeof PEOPLE_ADMINS[number])) return deny(res, 'Only Admin or Superadmin can add manual attendance.', 403)
  const parsed = manualAttendanceSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Enter the employee, date, branch, shift, times and reason.', 400)
  const input = parsed.data
  const validDate = new Date(input.date + 'T00:00:00Z')
  if (Number.isNaN(validDate.getTime()) || validDate.toISOString().slice(0,10) !== input.date || input.date > clinicDate()) return deny(res, 'Enter a valid date that is not in the future.', 400)
  if (input.timeOut <= input.timeIn) return deny(res, 'Time Out must be after Time In on the same day.', 400)
  if (input.date === clinicDate() && input.timeOut > clinicTime()) return deny(res, 'Time Out cannot be in the future.', 400)
  const [target, branchRow] = await Promise.all([
    prisma.user.findUnique({ where: { id: input.userId }, include: { employee: true } }),
    prisma.branch.findUnique({ where: { name: input.branch } })
  ])
  if (!target || !target.employee || NO_CLOCK_ROLES.includes(target.role)) return deny(res, 'Select an employee with an attendance account.', 400)
  if (!branchRow) return deny(res, 'Select a valid branch.', 400)
  if (input.shift === 'night' && !await branchNightAt(prisma, branchRow, input.date)) return deny(res, 'Night duty is not enabled for this branch on this date.', 400)
  const emp = target.employee, night = input.shift === 'night', now = new Date()
  const result = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'manual-attendance:' + input.userId + ':' + input.date}))`
    const existing = await tx.attendance.findUnique({ where: { userId_date: { userId: input.userId, date: input.date } } })
    if (existing && (night ? existing.nightClockIn || existing.nightClockOut || (existing.clockIn && !existing.clockOut) || (existing.clockOut && input.timeIn < existing.clockOut) : existing.clockIn || existing.clockOut || (existing.nightClockIn && input.timeOut > existing.nightClockIn))) return null
    const details = night ? { nightClockIn: input.timeIn, nightClockOut: input.timeOut, nightBranch: input.branch, homeBranchAtNight: emp.branch, roleAtNight: emp.role, rateAtNight: emp.rate, officerAtNight: emp.officer, benefitsAtNight: emp.benefits } : { clockIn: input.timeIn, clockOut: input.timeOut, branch: input.branch, homeBranchAtMorning: emp.branch, roleAtMorning: emp.role, rateAtMorning: emp.rate, officerAtMorning: emp.officer, benefitsAtMorning: emp.benefits }
    let row
    if (existing) {
      const updated = await tx.attendance.updateMany({ where: { id: existing.id, clockIn: existing.clockIn, clockOut: existing.clockOut, nightClockIn: existing.nightClockIn, nightClockOut: existing.nightClockOut }, data: { ...details, corrected: true } })
      if (!updated.count) return null
      row = await tx.attendance.findUniqueOrThrow({ where: { id: existing.id } })
    } else {
      row = await tx.attendance.create({ data: { id: 'ATT-' + randomUUID(), userId: input.userId, date: input.date, branch: input.branch, source: 'Manual entry', corrected: true, device: 'Manual attendance entry', ...details } })
    }
    const entry = await tx.auditLog.create({ data: { userId: req.user!.id, userName: req.user!.name + ' (' + req.user!.role + ')', module: 'Attendance', action: 'Manual attendance recorded', record: input.date + ' · ' + target.name + ' · [employee:' + target.employeeId + ']', oldValue: 'No ' + input.shift + ' shift recorded', newValue: JSON.stringify({ shift: input.shift, timeIn: input.timeIn, timeOut: input.timeOut, reason: input.reason }), branch: input.branch, time: clinicDate(now) + ' · ' + clinicTime(now), device: req.userAgent } })
    return { row, entry }
  }).catch(error => {
    if ((error as { code?: string })?.code === 'P2002') return null
    throw error
  })
  if (!result) return deny(res, 'This shift already exists or overlaps another shift. Review attendance and use correction if needed.', 409)
  return res.json({ attendance: attendanceClient({ ...result.row, user: { employeeId: target.employeeId, name: target.name } }), correction: attendanceCorrectionClient(result.entry) })
})

opsRouter.post('/attendance/correct', requireAny('attendance'), async (req, res) => {
  if (!PEOPLE_ADMINS.includes(req.user!.role as typeof PEOPLE_ADMINS[number])) return deny(res, 'This role cannot access this module')
  const parsed = correctSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Updated value and reason are required', 400)
  const targetId = parsed.data.userId || req.user!.id
  const k = parsed.data.field === 'Time In' ? 'clockIn' : parsed.data.field === 'Time Out' ? 'clockOut' : parsed.data.field === 'Night Time In' ? 'nightClockIn' : 'nightClockOut'
  const row = await prisma.attendance.findUnique({ where: { userId_date: { userId: targetId, date: parsed.data.date } } })
  const nightCorrection = k.startsWith('night')
  const dutyBranch = nightCorrection && process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? (row?.nightBranch || row?.branch) : row?.branch
  if (nightCorrection && (!row || (process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? !row.nightClockIn : !['Guimba', 'Cabanatuan'].includes(row.branch)))) return deny(res, 'A recorded night duty is required before correcting night attendance.', 400)
  if (row && !req.user!.allBranches && dutyBranch !== req.user!.branchName) return deny(res, 'This is not your branch.', 403)
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(parsed.data.updated)) return deny(res, 'Enter a valid time.', 400)
  if (row && k === 'clockIn' && row.clockOut && parsed.data.updated >= row.clockOut) return deny(res, 'Time In must be before Time Out.', 400)
  if (row && k === 'clockOut' && (!row.clockIn || parsed.data.updated <= row.clockIn)) return deny(res, 'Time Out must be after Time In.', 400)
  if (k.startsWith('night') && !/^([01]\d|2[0-3]):[0-5]\d$/.test(parsed.data.updated)) return deny(res, 'Enter a valid time.', 400)
  if (row && k === 'nightClockIn' && row.nightClockOut && parsed.data.updated >= row.nightClockOut) return deny(res, 'Night Time In must be before Night Time Out.', 400)
  if (row && k === 'nightClockOut' && (!row.nightClockIn || parsed.data.updated <= row.nightClockIn)) return deny(res, 'Night Time Out must be after Night Time In.', 400)
  if (row && k === 'nightClockIn' && row.clockIn && !row.clockOut) return deny(res, 'Time Out of the morning shift first.', 409)
  if (row && k === 'nightClockIn' && row.clockOut && parsed.data.updated < row.clockOut) return deny(res, 'Night Time In cannot precede morning Time Out.', 400)
  if (row && k === 'clockOut' && row.nightClockIn && parsed.data.updated > row.nightClockIn) return deny(res, 'Morning Time Out cannot be after Night Time In.', 400)
  if (row && k === 'clockIn' && row.nightClockIn && !row.clockOut) return deny(res, 'Correct morning Time Out before Night Time In.', 400)
  const configuredBreak = row && process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? await prisma.branchSchedule.findFirst({where:{branchName:row.branch,effectiveFrom:{lte:row.date}},select:{id:true}}) : null
  const original = row ? row[k] || '—' : '—'
  const resetBreak = row && shouldResetMorningBreak(k, row[k], parsed.data.updated, !!(configuredBreak || (process.env.TEMPORARY_BRANCH_ENABLED === 'true' && row.roleAtMorning) || (['Muñoz', 'Palayan'].includes(row.branch) && row.date >= '2026-11-11')))
  const saved = row
    ? await prisma.attendance.update({ where: { id: row.id }, data: { [k]: parsed.data.updated, corrected: true, ...(resetBreak ? { reviewedBreakMinutes: null, breakReviewedAt: null, breakReviewedBy: null } : {}) } })
    : await createAttendance({
      data: {
        id: 'ATT-' + randomUUID(),
        userId: targetId,
        date: parsed.data.date,
        clockIn: k === 'clockIn' ? parsed.data.updated : '',
        clockOut: k === 'clockOut' ? parsed.data.updated : '',
        source: 'Correction',
        branch: req.user!.branchName || 'Guimba',
        device: 'Branch workstation',
        corrected: true
      }
    })
  if (!saved) return deny(res, 'Attendance changed. Reload and review the correction.', 409)
  const target = await prisma.user.findUnique({ where: { id: targetId } })
  const entry = await audit(req, {
    module: 'Attendance',
    action: 'Attendance correction',
    record: parsed.data.date + ' · ' + parsed.data.field + ' · ' + (target?.name || 'Unknown staff') + (target?.employeeId ? ' · [employee:' + target.employeeId + ']' : ''),
    oldValue: original,
    newValue: parsed.data.updated + ' · ' + parsed.data.reason,
    branch: nightCorrection && process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? (saved.nightBranch || saved.branch) : saved.branch
  })
  res.json({
    attendance: attendanceClient({ ...saved, user: { employeeId: target?.employeeId || null, name: target?.name || req.user!.name } }),
    correction: attendanceCorrectionClient(entry)
  })
})

const breakReviewSchema = z.object({
  attendanceId: z.string().trim().min(1),
  minutes: z.number().int().min(0).max(60),
  reason: z.string().trim().min(1).max(500)
})

opsRouter.post('/attendance/break-review', requirePage('attendance'), async (req, res) => {
  if (!PEOPLE_ADMINS.includes(req.user!.role as typeof PEOPLE_ADMINS[number])) return deny(res, 'This role cannot access this module')
  const parsed = breakReviewSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, 'Enter break minutes between 0 and 60 and a reason.', 400)
  const row = await prisma.attendance.findUnique({ where: { id: parsed.data.attendanceId }, include: { user: { select: { employeeId: true, name: true } } } })
  if (!row) return deny(res, 'Attendance record not found.', 404)
  if (!req.user!.allBranches && row.branch !== req.user!.branchName) return deny(res, 'This is not your branch.')
  const configured = process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? await prisma.branchSchedule.findFirst({where:{branchName:row.branch,effectiveFrom:{lte:row.date}},orderBy:{effectiveFrom:'desc'}}) : null
  if ((!['Muñoz', 'Palayan'].includes(row.branch) || row.date < '2026-11-05') && !configured && !(process.env.TEMPORARY_BRANCH_ENABLED === 'true' && row.roleAtMorning)) return deny(res, 'This attendance record does not use the break-review policy.', 400)
  const start = toMins(row.clockIn), end = toMins(row.clockOut)
  if (start == null || end == null || end <= start || parsed.data.minutes > end - start) return deny(res, 'Time In and Time Out must be valid and the break cannot exceed the recorded time.', 400)
  if (row.date >= '2026-11-11' && parsed.data.minutes > Math.max(0, Math.min(end, 13 * 60) - Math.max(start, 12 * 60))) return deny(res, 'Break cannot exceed the recorded overlap with 12:00–1:00 PM.', 400)
  const now = new Date(), user = req.user!
  const saved = await prisma.$transaction(async tx => {
    const changed = await tx.attendance.update({ where: { id: row.id }, data: { reviewedBreakMinutes: parsed.data.minutes, breakReviewedAt: now, breakReviewedBy: user.id } })
    await tx.auditLog.create({ data: {
      userId: user.id, userName: user.name + ' (' + user.role + ')', module: 'Attendance', action: 'Meal break reviewed',
      record: row.id + ' · ' + row.date, oldValue: row.reviewedBreakMinutes == null ? 'Not reviewed' : String(row.reviewedBreakMinutes) + ' min',
      newValue: parsed.data.minutes + ' min · ' + parsed.data.reason, branch: row.branch,
      time: clinicDate() + ' · ' + now.toLocaleTimeString('en-PH', { timeZone: 'Asia/Manila', hour: 'numeric', minute: '2-digit' }), device: req.userAgent
    } })
    return changed
  })
  res.json(attendanceClient({ ...saved, user: row.user }))
})

const payrollInputSchema = z.object({
  employeeId: z.string().trim().min(1),
  periodId: z.string().trim().min(1),
  days: z.coerce.number().min(0),
  late: z.coerce.number().min(0),
  undertime: z.coerce.number().min(0),
  night: z.coerce.number().min(0),
  ot: z.coerce.number().min(0).optional().default(0),
  otApproved: z.boolean().optional().default(false),
  holiday: z.coerce.number().min(0).optional().default(0),
  holidayRegular: z.coerce.number().min(0).optional(),
  holidaySpecial: z.coerce.number().min(0).optional().default(0),
  holidayType: z.enum(['Regular', 'Special']).optional().default('Regular'),
  obCount: z.coerce.number().int().min(0).max(100).optional(),
  other: z.coerce.number().min(0).optional().default(0),
  reason: z.string().trim().min(1)
})

opsRouter.post('/payroll/inputs', requirePage('payroll'), async (req, res) => {
  if (!PEOPLE_ADMINS.includes(req.user!.role as typeof PEOPLE_ADMINS[number])) return deny(res, 'This role cannot access this module')
  const parsed = payrollInputSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, parsed.error.issues[0]?.message || 'Reason is required to update payroll', 400)
  const { holidayRegular, holidaySpecial, ...form } = parsed.data
  const emp = await prisma.employee.findUnique({ where: { id: form.employeeId }, include: { payrollEligibilityHistory: true } })
  if (!emp) return deny(res, 'Employee not found', 400)
  if (!payrollEligibleForPeriod(emp, form.periodId)) return deny(res, 'Employee is not payroll eligible for this cutoff.', 409)
  if (!req.user!.allBranches && emp.branch !== req.user!.branchName) return deny(res, 'This is not your branch')
  const regular = holidayRegular ?? form.holiday
  const special = Number(holidaySpecial) || 0
  const by = req.user!.name + ' (' + req.user!.role + ')'
  const where = { employeeId_periodId: { employeeId: form.employeeId, periodId: form.periodId } }
  const previous = await prisma.payrollInput.findUnique({ where })
  const base = {
    employeeId: form.employeeId,
    periodId: form.periodId,
    days: form.days,
    late: form.late,
    undertime: form.undertime,
    night: form.night,
    ot: form.ot,
    otApproved: form.otApproved,
    holiday: regular,
    obCount: form.obCount ?? previous?.obCount ?? 0,
    obHomeBranch: previous?.obHomeBranch || ((form.obCount ?? 0) > 0 ? emp.branch : ''),
    other: form.other,
    reason: form.reason,
    by
  }
  const saved = await prisma.payrollInput.upsert({
    where,
    create: { ...base, holidaySpecial: special, holidayType: 'Regular' },
    update: { ...base, holidaySpecial: special, holidayType: 'Regular' }
  })
  await audit(req, { module: 'Payroll', action: 'Payroll input updated from Time In', record: emp.name + ' · ' + form.periodId, branch: emp.branch, oldValue: 'OB count: ' + (previous?.obCount ?? 0), newValue: 'OB count: ' + saved.obCount + ' · OB branch: ' + (saved.obHomeBranch || '—') + ' · Reason: ' + form.reason })
  res.json(payrollInputClient(saved))
})

opsRouter.delete('/payroll/inputs/:employeeId/:periodId', requirePage('payroll'), async (req, res) => {
  if (!PEOPLE_ADMINS.includes(req.user!.role as typeof PEOPLE_ADMINS[number])) return deny(res, 'This role cannot access this module')
  const employeeId = String(req.params.employeeId)
  const periodId = String(req.params.periodId)
  const existing = await prisma.payrollInput.findUnique({ where: { employeeId_periodId: { employeeId, periodId } } })
  if (!existing) return deny(res, 'No payroll update to reset', 404)
  await prisma.payrollInput.delete({ where: { id: existing.id } })
  await audit(req, { module: 'Payroll', action: 'Payroll reset to Time In', record: employeeId + ' · ' + periodId, branch: req.user!.branchName || 'Guimba' })
  res.json({ ok: true, employeeId, periodId })
})

const amountOrNull = z.preprocess(v => {
  if (v === '' || v === undefined || v === null) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : v
}, z.number().min(0).nullable())
const contributionOverrideSchema = z.object({
  employeeId: z.string().trim().min(1),
  fromPeriod: z.string().trim().regex(/^\d{4}-\d{2}-[AB]$/),
  sss: amountOrNull,
  phil: amountOrNull,
  pagibig: amountOrNull,
  reason: z.string().trim().min(1)
})

opsRouter.post('/payroll/overrides', requirePage('payroll'), async (req, res) => {
  if (!PEOPLE_ADMINS.includes(req.user!.role as typeof PEOPLE_ADMINS[number])) return deny(res, 'This role cannot access this module')
  const parsed = contributionOverrideSchema.safeParse(req.body)
  if (!parsed.success) return deny(res, parsed.error.issues[0]?.message || 'Reason is required for a contribution override', 400)
  const form = parsed.data
  const emp = await prisma.employee.findUnique({ where: { id: form.employeeId } })
  if (!emp) return deny(res, 'Employee not found', 400)
  if (!req.user!.allBranches && emp.branch !== req.user!.branchName) return deny(res, 'This is not your branch')
  const blank = (v: number | '' | null | undefined) => v === '' || v === undefined || v === null ? null : v
  const saved = await prisma.contributionOverride.create({
    data: {
      employeeId: form.employeeId,
      fromPeriod: form.fromPeriod,
      sss: blank(form.sss),
      phil: blank(form.phil),
      pagibig: blank(form.pagibig),
      reason: form.reason,
      by: req.user!.name + ' (' + req.user!.role + ')'
    }
  })
  await audit(req, {
    module: 'Payroll',
    action: 'Contribution override saved',
    record: emp.name + ' · ' + form.fromPeriod,
    branch: emp.branch,
    newValue: form.reason
  })
  res.json(contributionOverrideClient(saved))
})

