import { createHash, randomBytes } from 'node:crypto'
import argon2 from 'argon2'
import { prisma } from './prisma.js'
import { ALL_BRANCH_ROLES, canPage, clinicDate } from './clinical.js'
import { dutyAccessBranch } from './dutyAccess.js'
import type { Guard } from './router.js'
import { normalizePassword } from './password.js'

export const COOKIE = 'arc_session'
export { canPage }

export type AuthedUser = {
  id: string
  name: string
  email: string
  role: string
  branchName: string | null
  employeeId: string | null
  allBranches: boolean
  homeBranchName?: string | null
  temporaryDuty?: boolean
  temporaryBranchEnabled?: boolean
  strictBranchScope?: boolean
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')
export const newToken = () => randomBytes(32).toString('hex')
export const hashPassword = (password: string) => argon2.hash(normalizePassword(password))
export const verifyPassword = (hash: string, password: string) => argon2.verify(hash, normalizePassword(password))

export function cookieOpts(remember: boolean) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production' || process.env.COOKIE_SECURE === 'true',
    path: '/',
    ...(remember ? { maxAge: 7 * 24 * 3600 * 1000 } : {})
  }
}

export function toUser(row: { id: string; name: string; email: string; role: string; branchName: string | null; employeeId: string | null }): AuthedUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    branchName: row.branchName,
    employeeId: row.employeeId,
    allBranches: ALL_BRANCH_ROLES.includes(row.role),
    strictBranchScope: !ALL_BRANCH_ROLES.includes(row.role),
    ...(process.env.TEMPORARY_BRANCH_ENABLED === 'true' ? { temporaryBranchEnabled: true, homeBranchName: row.branchName } : {})
  }
}

export async function loadSession(token?: string) {
  if (!token) return null
  const session = await prisma.session.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { user: true }
  })
  if (!session || session.expiresAt < new Date() || session.user.status !== 'Active') return null
  const user = toUser(session.user)
  // Kept off until branch selection, payroll attribution, and browser data
  // invalidation are completed and verified together.
  if (process.env.TEMPORARY_BRANCH_ENABLED === 'true' && !user.allBranches && user.employeeId) {
    const open = await prisma.attendance.findMany({ where: { userId: user.id, date: clinicDate(), OR: [{ clockIn: { not: '' }, clockOut: '' }, { nightClockIn: { not: '' }, nightClockOut: '' }] }, orderBy: { date: 'desc' }, take: 2 })
    const stale = open.length > 1
    const attendance = open[0] || null
    const branch = stale ? null : dutyAccessBranch(user.branchName, attendance)
    user.homeBranchName = user.branchName
    user.temporaryDuty = !!attendance && branch !== user.branchName
    user.branchName = branch
  }
  return { id: session.id, user }
}

const mark = (guard: Guard) => Object.assign(() => {}, { _guard: guard })
export const requireAuth = mark({ auth: true })
export const requirePage = (page: string) => mark({ auth: true, page })
export const requireAny = (...pages: string[]) => mark({ auth: true, any: pages })

export function canAccessBranch(user: AuthedUser, branch: string) {
  if (user.allBranches) return true
  return user.branchName === branch
}

export function servicingBranch(e: { branch: string; transferredTo?: string | null }) {
  return e.transferredTo || e.branch
}
