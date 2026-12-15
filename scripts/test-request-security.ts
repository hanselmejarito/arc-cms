import assert from 'node:assert/strict'
import { NextRequest } from 'next/server'
import { dispatch } from '../lib/dispatch.js'
process.env.CLIENT_ORIGIN = 'http://localhost:3000'
const call = async (origin?: string, header?: string) => dispatch(new NextRequest('http://localhost:3000/api/auth/login', {
  method: 'POST', headers: { ...(origin ? { origin } : {}), ...(header ? { 'x-arc-request': header } : {}), 'content-type': 'application/json' }, body: '{}'
}))
assert.equal((await call()).status, 403)
assert.equal((await call('http://localhost:3000')).status, 403)
assert.equal((await call('http://evil.localhost:3000', '1')).status, 403)
assert.equal((await call('null', '1')).status, 403)
assert.equal((await call('http://localhost:3000', '1')).status, 400)
assert.equal((await dispatch(new NextRequest('http://localhost:3000/api/health'))).status, 200)
console.log('Origin and custom-header enforcement: PASS')
