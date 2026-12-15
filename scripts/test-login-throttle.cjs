const fs = require('node:fs'), ts = require('typescript'), assert = require('node:assert/strict')
const counters = new Map()
let fail = false
const prisma = {
 $transaction: async fn => fn(prisma),
 $executeRaw: async parts => assert.match(parts[0], /pg_advisory_xact_lock/),
 $queryRaw: async (parts, key) => {
  if (fail) throw Error('database unavailable')
  const sql = parts.join('?')
  const attempts = counters.get(key) || 0
  if (/^\s*SELECT/.test(sql)) {
   assert.match(sql, /INTERVAL '15 minutes'/)
   const threshold = sql.match(/"attempts" >= (\d+)/)
   assert.ok(threshold)
   return attempts >= Number(threshold[1]) ? [{ attempts }] : []
  }
  assert.match(sql, /INSERT INTO "LoginThrottle"/)
  counters.set(key, attempts + 1)
  return [{ attempts: attempts + 1 }]
 },
 user: { findFirst: async () => null }
}
class ApiRouter { constructor() { this.routes = [] } post(path, ...args) { this.routes.push({ path, handler: args.at(-1) }) } get() {} }
const mocks = { '../prisma.js': { prisma }, '../clinical.js': { ALL_BRANCH_ROLES: [] }, '../auth.js': { requireAuth: () => {} }, '../audit.js': {}, '../router.js': { ApiRouter } }
const js = ts.transpileModule(fs.readFileSync('lib/routes/auth.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
const out = {}; new Function('require', 'exports', js)(name => mocks[name] || require(name), out)
const login = out.authRouter.routes.find(r => r.path === '/login').handler
const call = async (email, ip) => { const res = { code: 200, status(n) { this.code = n; return this }, json(body) { this.body = body; return this } }; await login({ body: { email, password: 'incorrect' }, get: () => ip }, res); return res.code }
;(async () => {
 process.env.VERCEL = '1'
 const warn = console.warn; console.warn = () => {}
 try {
  for (let i = 0; i < 30; i++) assert.equal(await call('user' + i, '192.0.2.1'), 401)
  assert.equal(await call('another', '192.0.2.1'), 429)
  counters.clear()
  for (let i = 0; i < 10; i++) assert.equal(await call('same', '192.0.2.' + i), 401)
  assert.equal(await call('SAME', '198.51.100.1'), 429)
  fail = true; await assert.rejects(call('someone', '198.51.100.2'), /database unavailable/)
 } finally { console.warn = warn }
 console.log('Shared source and distributed account limits, fail-closed storage: PASS')
})().catch(e => { console.error(e); process.exitCode = 1 })
