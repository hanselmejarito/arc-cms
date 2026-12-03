import { z } from 'zod'
import { createHash } from 'node:crypto'
import { prisma } from '../prisma.js'
import { ALL_BRANCH_ROLES } from '../clinical.js'
import { COOKIE, cookieOpts, hashToken, newToken, requireAuth, toUser, verifyPassword } from '../auth.js'
import { audit } from '../audit.js'
import { ApiRouter } from '../router.js'

export const authRouter = new ApiRouter()

const loginSchema = z.object({
  email: z.string().trim().min(1, 'Email or username is required').max(254),
  password: z.string().min(1, 'Password is required').max(1024),
  remember: z.boolean().optional()
})

authRouter.post('/login', async (req, res) => {
  const parsed = loginSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid login' })
  const email = parsed.data.email.trim()
  // Shared, atomic counters across server instances. Fail closed if the table is unavailable.
  const source = process.env.VERCEL === '1' ? req.get('x-vercel-forwarded-for').split(',')[0].trim() : ''
  const limits = [
    { key: 'global', max: 1000 },
    ...(source ? [{ key: 'source:' + source, max: 30 }] : [])
  ]
  for (const limit of limits) {
    const key = createHash('sha256').update(limit.key).digest('hex')
    const attempts = await prisma.$queryRaw<{ attempts: number }[]>`
      INSERT INTO "LoginThrottle" ("key", "attempts", "windowStart")
      VALUES (${key}, 1, CURRENT_TIMESTAMP)
      ON CONFLICT ("key") DO UPDATE SET
        "attempts" = CASE WHEN "LoginThrottle"."windowStart" <= CURRENT_TIMESTAMP - INTERVAL '15 minutes'
          THEN 1 ELSE "LoginThrottle"."attempts" + 1 END,
        "windowStart" = CASE WHEN "LoginThrottle"."windowStart" <= CURRENT_TIMESTAMP - INTERVAL '15 minutes'
          THEN CURRENT_TIMESTAMP ELSE "LoginThrottle"."windowStart" END
      RETURNING "attempts"`
    if (attempts[0].attempts > limit.max) {
      console.warn('Login rate limit exceeded', { scope: limit.key.split(':')[0] })
      return res.status(429).json({ error: 'Too many sign-in attempts. Please wait 15 minutes and try again.' })
    }
  }
  const accountKey = createHash('sha256').update('account:' + email.toLowerCase()).digest('hex')
  const remember = !!parsed.data.remember
  const maxAge = remember ? 7 * 24 * 3600 * 1000 : 12 * 3600 * 1000
  // Serialize attempts for one account so concurrent failures cannot bypass the limit.
  const result = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${accountKey}, 0))`
    const locked = await tx.$queryRaw<{ attempts: number }[]>`
      SELECT "attempts" FROM "LoginThrottle"
      WHERE "key" = ${accountKey} AND "attempts" >= 10
        AND "windowStart" > clock_timestamp() - INTERVAL '15 minutes'`
    if (locked.length) return { status: 'locked' as const }
    const user = await tx.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' }, status: 'Active' }
    })
    if (!user || !(await verifyPassword(user.passwordHash, parsed.data.password))) {
      await tx.$queryRaw`INSERT INTO "LoginThrottle" ("key", "attempts", "windowStart")
        VALUES (${accountKey}, 1, clock_timestamp())
        ON CONFLICT ("key") DO UPDATE SET
          "attempts" = CASE WHEN "LoginThrottle"."windowStart" <= clock_timestamp() - INTERVAL '15 minutes'
            THEN 1 ELSE "LoginThrottle"."attempts" + 1 END,
          "windowStart" = CASE WHEN "LoginThrottle"."windowStart" <= clock_timestamp() - INTERVAL '15 minutes'
            OR "LoginThrottle"."attempts" + 1 = 10 THEN clock_timestamp() ELSE "LoginThrottle"."windowStart" END
        RETURNING "attempts"`
      return { status: 'invalid' as const }
    }
    await tx.$executeRaw`DELETE FROM "LoginThrottle" WHERE "key" = ${accountKey}`
    const token = newToken()
    await tx.session.create({
      data: {
        tokenHash: hashToken(token), userId: user.id, expiresAt: new Date(Date.now() + maxAge),
        userAgent: req.get('user-agent')?.slice(0, 180) || ''
      }
    })
    return { status: 'ok' as const, user, token }
  }, { maxWait: 10000, timeout: 20000 })
  if (result.status === 'locked') {
    console.warn('Login rate limit exceeded', { scope: 'account' })
    return res.status(429).json({ error: 'Too many sign-in attempts. Please wait 15 minutes and try again.' })
  }
  if (result.status === 'invalid') return res.status(401).json({ error: 'Username/email or password is incorrect' })
  const { user, token } = result
  const authed = toUser(user)
  await audit(req, {
    module: 'Auth',
    action: 'Signed in',
    record: user.email,
    branch: user.branchName || 'Guimba',
    actor: authed
  })
  res.cookie(COOKIE, token, cookieOpts(remember))
  res.json({ user: authed })
})

authRouter.post('/logout', requireAuth, async (req, res) => {
  const user = req.user!
  await audit(req, {
    module: 'Auth',
    action: 'Signed out',
    record: user.email,
    branch: user.branchName || 'Guimba'
  })
  if (req.sessionId) await prisma.session.delete({ where: { id: req.sessionId } }).catch(() => {})
  res.clearCookie(COOKIE, { path: '/' })
  res.json({ ok: true })
})

authRouter.get('/me', async (req, res) => {
  if (process.env.TEMPORARY_BRANCH_ENABLED === 'true') return res.json({ user: req.user || null })
  const token = req.cookies?.[COOKIE]
  if (!token) return res.json({ user: null })
  const session = await prisma.session.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { user: true }
  })
  if (!session || session.expiresAt < new Date() || session.user.status !== 'Active') {
    return res.json({ user: null })
  }
  res.json({
    user: {
      id: session.user.id,
      name: session.user.name,
      email: session.user.email,
      role: session.user.role,
      branchName: session.user.branchName,
      employeeId: session.user.employeeId,
      allBranches: ALL_BRANCH_ROLES.includes(session.user.role)
    }
  })
})
