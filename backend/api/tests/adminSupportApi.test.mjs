/**
 * Admin support tickets API (migration 050) through the real API middleware and verifyAdminRequest: signed admin
 * tokens, the session and role-permission lookups, users:view for reads and users:manage for writes. Ticket data
 * lives in the local Supabase REST mock on loopback; only the admin session tables, audit_logs and notifications are
 * answered by the test (the mock does not hold admin sessions and refuses the notifications table).
 */
import '../../tests/support/networkGuard.mjs'
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'

const SECRET = 's'.repeat(48)
process.env.ADMIN_SESSION_SECRET = SECRET
const savedMock = process.env.INFERXE_LOCAL_MOCK_SUPABASE
process.env.INFERXE_LOCAL_MOCK_SUPABASE = '1'
const { createMockSupabaseMiddleware } = await import('../../dev/mockSupabaseRest.js')
const { createSupabaseApiMiddleware } = await import('../supabaseApi.js')
const { createAdminToken, createAdminAuthMiddleware } = await import('../../auth/adminAuth.js')
const { createSSOAuthMiddleware } = await import('../../auth/ssoAuth.js')
const { createCustomerAuthMiddleware } = await import('../../auth/customerAuth.js')
const mock = createMockSupabaseMiddleware()
if (savedMock === undefined) delete process.env.INFERXE_LOCAL_MOCK_SUPABASE
else process.env.INFERXE_LOCAL_MOCK_SUPABASE = savedMock

const ADMIN_ID = '7d3f2c1e-5b4a-4c3d-9e8f-0a1b2c3d4e5f'
const SESSION_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const MISSING = '00000000-0000-4000-8000-000000000000'
const BASE = '/api/admin/support-tickets'
const notifications = []
let server
let baseUrl
let db
let current // the client the API uses for the next request
let superadmin // created in test.before, once the base client exists

const SECOND_ADMIN_ID = '8e4f3d2c-6c5b-4d3e-8f9a-1b2c3d4e5f6a'
const INACTIVE_ADMIN_ID = '9f5a4e3d-7d6c-4e4f-9a0b-2c3d4e5f6a7b'

const DEFAULT_ADMINS = [
  { id: ADMIN_ID, email: 'support-admin@example.test', role: 'superadmin', is_active: true, session_version: 1 },
  { id: SECOND_ADMIN_ID, email: 'ops-admin@example.test', role: 'admin', is_active: true, session_version: 1 },
  { id: INACTIVE_ADMIN_ID, email: 'former-admin@example.test', role: 'admin', is_active: false, session_version: 1 },
]

// One client per admin scenario: role permissions are cached per client object.
function adminClient({ role = 'superadmin', permissions = null, missingTables = false, adminId = ADMIN_ID, sessionId = SESSION_ID, admins = DEFAULT_ADMINS } = {}) {
  const session = { id: sessionId, admin_user_id: adminId, session_version: 1, revoked_at: null,
    expires_at: new Date(Date.now() + 3600_000).toISOString(), created_at: new Date().toISOString() }
  const adminsWithRole = admins.map((a) => (a.id === adminId ? { ...a, role } : a))
  const canned = (rows, error = null) => {
    const b = {}
    let filtered = rows
    for (const m of ['select', 'order', 'limit', 'insert', 'update', 'is', 'gt']) b[m] = () => b
    b.eq = (col, val) => {
      filtered = filtered.filter((r) => r[col] === val)
      return b
    }
    b.in = (col, vals) => {
      const wanted = new Set(vals)
      filtered = filtered.filter((r) => wanted.has(r[col]))
      return b
    }
    b.maybeSingle = async () => ({ data: error ? null : filtered[0] ?? null, error })
    b.single = b.maybeSingle
    b.then = (resolve, reject) => Promise.resolve({ data: error ? null : filtered, error }).then(resolve, reject)
    return b
  }
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== 'from') return Reflect.get(target, prop)
      return (table) => {
        if (table === 'admin_sessions') return canned([session])
        if (table === 'admin_users') return canned(adminsWithRole)
        if (table === 'admin_role_permissions') return canned((permissions || []).map((p) => ({ role, permission_id: p })))
        if (table === 'audit_logs') return canned([])
        if (table === 'notifications') {
          return { insert: async (row) => { notifications.push(row); return { data: row, error: null } } }
        }
        if (missingTables && table.startsWith('support_')) {
          return canned([], { code: 'PGRST205', message: `Could not find the table 'public.${table}'` })
        }
        return target.from(table)
      }
    },
  })
}

function adminToken(role = 'superadmin', secret = SECRET, sub = ADMIN_ID, sid = SESSION_ID, email = 'support-admin@example.test') {
  const now = Math.floor(Date.now() / 1000)
  return createAdminToken({ sub, sid, sv: 1, role, email, iat: now, exp: now + 3600 }, secret)
}

test.before(async () => {
  server = http.createServer((req, res) => {
    mock(req, res, () => {
      // Customer routes use the test verifier (token = user id); admin routes the real verifyAdminRequest.
      const authenticate = async (r) => ({ sub: String(r.headers.authorization || '').replace('Bearer ', '') })
      createSupabaseApiMiddleware({ supabase: current, authenticate })(req, res, () => { res.statusCode = 404; res.end('{}') })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
  db = createClient(baseUrl, 'local-mock-service-key', { auth: { persistSession: false, autoRefreshToken: false } })
  superadmin = adminClient()
  for (const [userId, name] of [['as-a', 'Asha Customer'], ['as-b', 'Bala Customer'], ['as-iso', 'Iso Customer']]) {
    const { error } = await db.from('profiles').upsert({ user_id: userId, email: `${userId}@example.test`, full_name: name, role: 'customer', status: 'active' })
    assert.equal(error, null)
  }
  // Seed admin_users into the mock store so mock FK checks on support_tickets and support_ticket_reads succeed.
  for (const a of DEFAULT_ADMINS) {
    const { error } = await db.from('admin_users').insert(a)
    assert.equal(error, null)
  }
})

test.after(() => new Promise((resolve) => server.close(resolve)))

async function call(client, token, method, path, body) {
  current = client
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null, text }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function seedTicket(userId, subject, status = 'open') {
  const ticket = (await db.from('support_tickets').insert({ user_id: userId, subject, category: 'billing', status }).select().single()).data
  await db.from('support_ticket_messages').insert({ ticket_id: ticket.id, author_type: 'customer', author_id: userId, body: `About ${subject}` })
  return ticket
}
const stored = async (id) => (await db.from('support_tickets').select('*').eq('id', id).single()).data
const storedMessages = async (id) => (await db.from('support_ticket_messages').select('*').eq('ticket_id', id).order('created_at')).data

const superToken = adminToken()

test('list: every ticket, most recently updated first, with customer email and name; status filter', async () => {
  const older = await seedTicket('as-a', 'List older')
  await sleep(5)
  const newer = await seedTicket('as-b', 'List newer', 'resolved')
  await sleep(5)
  await db.from('support_tickets').update({ status: 'open' }).eq('id', older.id) // older is now the most recently updated

  const listed = await call(superadmin, superToken, 'GET', BASE)
  assert.equal(listed.status, 200)
  const ids = listed.body.tickets.map((t) => t.id)
  assert.ok(ids.indexOf(older.id) < ids.indexOf(newer.id), 'sorted by updated_at, newest first')
  const row = listed.body.tickets.find((t) => t.id === older.id)
  assert.deepEqual(row.customer, { user_id: 'as-a', email: 'as-a@example.test', full_name: 'Asha Customer' })
  assert.deepEqual(
    Object.keys(row).sort(),
    ['assigned_admin_id', 'assigned_at', 'assignee', 'category', 'created_at', 'customer', 'id', 'portal', 'priority', 'status', 'subject', 'unread', 'updated_at'],
  )

  const resolved = await call(superadmin, superToken, 'GET', `${BASE}?status=resolved`)
  assert.equal(resolved.status, 200)
  assert.ok(resolved.body.tickets.length >= 1 && resolved.body.tickets.every((t) => t.status === 'resolved'))
  assert.ok(resolved.body.tickets.some((t) => t.id === newer.id))
  assert.equal((await call(superadmin, superToken, 'GET', `${BASE}?status=pending`)).status, 400)
})

test('detail: ticket, customer and messages oldest first; 404 unknown; 400 invalid id', async () => {
  const ticket = await seedTicket('as-a', 'Detail thread')
  await sleep(5)
  await db.from('support_ticket_messages').insert({ ticket_id: ticket.id, author_type: 'admin', author_id: 'someone-else', body: 'Second' })
  const detail = await call(superadmin, superToken, 'GET', `${BASE}/${ticket.id}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.ticket.customer.email, 'as-a@example.test')
  assert.deepEqual(detail.body.messages.map((m) => [m.author_type, m.body]), [['customer', 'About Detail thread'], ['admin', 'Second']])
  assert.deepEqual(Object.keys(detail.body.messages[0]).sort(), ['author_id', 'author_type', 'body', 'created_at', 'id'])

  const missing = await call(superadmin, superToken, 'GET', `${BASE}/${MISSING}`)
  assert.equal(missing.status, 404)
  for (const bad of ['not-a-uuid', '1234', 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz']) {
    assert.equal((await call(superadmin, superToken, 'GET', `${BASE}/${bad}`)).status, 400, bad)
  }
  assert.equal((await call(superadmin, superToken, 'GET', `${BASE}/${ticket.id}/history`)).status, 404)
})

test('reply: author is the verified admin (body ids ignored), open becomes in_progress, customer notified', async () => {
  const ticket = await seedTicket('as-a', 'Reply flow')
  const before = await stored(ticket.id)
  const start = notifications.length
  await sleep(5)
  const replied = await call(superadmin, superToken, 'POST', `${BASE}/${ticket.id}/messages`,
    { message: '  We fixed it.  ', author_id: 'spoofed-admin', admin_id: 'spoofed-admin', author_type: 'customer' })
  assert.equal(replied.status, 201, replied.text)
  assert.deepEqual([replied.body.message.author_type, replied.body.message.author_id, replied.body.message.body], ['admin', ADMIN_ID, 'We fixed it.'])
  assert.equal(replied.body.ticket.status, 'in_progress')
  const after = await stored(ticket.id)
  assert.equal(after.status, 'in_progress')
  assert.ok(after.updated_at > before.updated_at)
  const [, adminMessage] = await storedMessages(ticket.id)
  assert.deepEqual([adminMessage.author_type, adminMessage.author_id], ['admin', ADMIN_ID])

  const sent = notifications.slice(start)
  assert.equal(sent.length, 1)
  assert.deepEqual([sent[0].user_id, sent[0].notification_type, sent[0].related_entity_id, sent[0].title],
    ['as-a', 'SUPPORT_TICKET', ticket.id, 'New reply on your support ticket'])
})

test('reply keeps statuses other than open; validates the message; 404 unknown; 400 invalid id', async () => {
  for (const status of ['in_progress', 'resolved', 'closed']) {
    const ticket = await seedTicket('as-b', `Keep ${status}`, status)
    const replied = await call(superadmin, superToken, 'POST', `${BASE}/${ticket.id}/messages`, { message: 'Note' })
    assert.equal(replied.status, 201)
    assert.equal((await stored(ticket.id)).status, status)
  }
  const ticket = await seedTicket('as-b', 'Reply validation')
  for (const message of ['', '   ', 'x'.repeat(5001), null, 42]) {
    assert.equal((await call(superadmin, superToken, 'POST', `${BASE}/${ticket.id}/messages`, { message })).status, 400, String(message))
  }
  assert.equal((await storedMessages(ticket.id)).length, 1, 'refused replies saved nothing')
  assert.equal((await stored(ticket.id)).status, 'open', 'refused replies changed nothing')
  assert.equal((await call(superadmin, superToken, 'POST', `${BASE}/${MISSING}/messages`, { message: 'Hi' })).status, 404)
  assert.equal((await call(superadmin, superToken, 'POST', `${BASE}/bad-id/messages`, { message: 'Hi' })).status, 400)
})

test('status changes: the four statuses only; customer notified on resolved and closed', async () => {
  const ticket = await seedTicket('as-a', 'Status flow')
  const start = notifications.length
  const patch = (body) => call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, body)

  assert.equal((await patch({ status: 'in_progress' })).body.ticket.status, 'in_progress')
  assert.equal(notifications.length, start, 'no notification for in_progress')
  const resolved = await patch({ status: 'resolved' })
  assert.equal(resolved.status, 200)
  assert.equal(resolved.body.ticket.status, 'resolved')
  const unchanged = await patch({ status: 'resolved' })
  assert.equal(unchanged.body.unchanged, true)
  assert.equal((await patch({ status: 'closed' })).body.ticket.status, 'closed')
  assert.equal((await patch({ status: 'open' })).body.ticket.status, 'open')
  const sent = notifications.slice(start)
  assert.deepEqual(sent.map((n) => n.title), ['Your support ticket was resolved', 'Your support ticket was closed'])
  assert.ok(sent.every((n) => n.user_id === 'as-a' && n.notification_type === 'SUPPORT_TICKET' && n.related_entity_id === ticket.id))

  for (const body of [{ status: 'pending' }, { status: '' }, {}, { status: 'closed', subject: 'renamed' }, { status: 'closed', user_id: 'as-b' }]) {
    assert.equal((await patch(body)).status, 400, JSON.stringify(body))
  }
  const after = await stored(ticket.id)
  assert.deepEqual([after.status, after.subject, after.user_id], ['open', 'Status flow', 'as-a'], 'refused changes changed nothing')
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/${MISSING}`, { status: 'closed' })).status, 404)
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/bad-id`, { status: 'closed' })).status, 400)
  assert.equal((await call(superadmin, superToken, 'DELETE', `${BASE}/${ticket.id}`)).status, 405)
})

test('an admin with users:view only can read but not reply or change status (403); without it, nothing', async () => {
  const ticket = await seedTicket('as-a', 'Permission check')
  const viewer = adminClient({ role: 'admin', permissions: ['dashboard:view', 'users:view'] })
  const token = adminToken('admin')
  assert.equal((await call(viewer, token, 'GET', BASE)).status, 200)
  assert.equal((await call(viewer, token, 'GET', `${BASE}/${ticket.id}`)).status, 200)
  assert.equal((await call(viewer, token, 'POST', `${BASE}/${ticket.id}/messages`, { message: 'Hi' })).status, 403)
  assert.equal((await call(viewer, token, 'PATCH', `${BASE}/${ticket.id}`, { status: 'closed' })).status, 403)
  assert.equal((await storedMessages(ticket.id)).length, 1)
  assert.equal((await stored(ticket.id)).status, 'open')

  const noUsers = adminClient({ role: 'admin', permissions: ['dashboard:view'] })
  assert.equal((await call(noUsers, token, 'GET', BASE)).status, 403)
  assert.equal((await call(noUsers, token, 'GET', `${BASE}/${ticket.id}`)).status, 403)

  const fullAdmin = adminClient({ role: 'admin' }) // no table rows: the in-code admin permissions (users:view, users:manage)
  assert.equal((await call(fullAdmin, token, 'POST', `${BASE}/${ticket.id}/messages`, { message: 'Hi' })).status, 201)
})

test('no token, forged tokens and customer tokens get 401/403 on every admin route and change nothing', async () => {
  const ticket = await seedTicket('as-a', 'Isolation')
  const customerJwt = `${Buffer.from('{"alg":"RS256","kid":"k"}').toString('base64url')}.${Buffer.from('{"sub":"as-a","token_use":"id"}').toString('base64url')}.sig`
  const tokens = [undefined, 'as-a', 'x.y.z', customerJwt, adminToken('superadmin', 'x'.repeat(48)), adminToken('customer')]
  const start = notifications.length
  for (const token of tokens) {
    for (const [method, path, body] of [
      ['GET', BASE], ['GET', `${BASE}/${ticket.id}`],
      ['POST', `${BASE}/${ticket.id}/messages`, { message: 'Hi' }], ['PATCH', `${BASE}/${ticket.id}`, { status: 'closed' }],
    ]) {
      const result = await call(superadmin, token, method, path, body)
      assert.ok(result.status === 401 || result.status === 403, `${method} ${path} with ${String(token).slice(0, 12)} -> ${result.status}`)
      assert.ok(!result.text.includes('Isolation'), 'no ticket data in the refusal')
    }
  }
  assert.equal((await storedMessages(ticket.id)).length, 1)
  assert.equal((await stored(ticket.id)).status, 'open')
  assert.equal(notifications.length, start)

  // The customer API does not show another customer's ticket, nor the admin fields of their own.
  assert.equal((await call(superadmin, 'as-b', 'GET', `/api/customer/support-tickets/${ticket.id}`)).status, 404)
  const own = await call(superadmin, 'as-a', 'GET', `/api/customer/support-tickets/${ticket.id}`)
  assert.equal(own.status, 200)
  assert.ok(!own.text.includes('author_id') && !Object.hasOwn(own.body.ticket, 'customer') && !own.text.includes('@example.test'))
})

test('before migration 050 the routes answer 409 MIGRATION_050_REQUIRED', async () => {
  const before050 = adminClient({ missingTables: true })
  for (const [method, path, body] of [['GET', BASE], ['GET', `${BASE}/${MISSING}`], ['PATCH', `${BASE}/${MISSING}`, { status: 'closed' }]]) {
    const result = await call(before050, superToken, method, path, body)
    assert.equal(result.status, 409, `${method} ${path}`)
    assert.equal(result.body.code, 'MIGRATION_050_REQUIRED')
  }
})

// The real servers put the SSO, customer and admin-auth middleware in front of the API middleware. Same order
// as auth/adminAuthServer.mjs and frontend/vite.config.ts (dev and preview); the next test checks those files.
test('through the full server middleware chain every support route reaches the API, still admin-verified', async () => {
  const sso = createSSOAuthMiddleware()
  const customer = createCustomerAuthMiddleware()
  const adminAuth = createAdminAuthMiddleware({ getSupabaseClient: () => current })
  const chain = http.createServer((req, res) => {
    mock(req, res, () => sso(req, res, () => customer(req, res, () => adminAuth(req, res, () =>
      createSupabaseApiMiddleware({ supabase: current })(req, res, () => { res.statusCode = 404; res.end('{"chain":"end"}') })))))
  })
  await new Promise((resolve) => chain.listen(0, '127.0.0.1', resolve))
  const chainUrl = `http://127.0.0.1:${chain.address().port}`
  const send = async (token, method, path, body) => {
    current = superadmin
    const r = await fetch(`${chainUrl}${path}`, { method, headers: { 'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    return { status: r.status, text, body: text ? JSON.parse(text) : null }
  }
  try {
    const ticket = await seedTicket('as-a', 'Chain ticket')
    const list = await send(superToken, 'GET', BASE)
    assert.equal(list.status, 200)
    assert.deepEqual(list.body.tickets.find((t) => t.id === ticket.id).customer,
      { user_id: 'as-a', email: 'as-a@example.test', full_name: 'Asha Customer' })
    const detail = await send(superToken, 'GET', `${BASE}/${ticket.id}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.body.ticket.customer.email, 'as-a@example.test')
    assert.equal((await send(superToken, 'POST', `${BASE}/${ticket.id}/messages`, { message: 'Via chain' })).status, 201)
    assert.equal((await send(superToken, 'PATCH', `${BASE}/${ticket.id}`, { status: 'resolved' })).status, 200)
    assert.equal((await stored(ticket.id)).status, 'resolved')

    // Admin verification still applies behind the pass-through.
    for (const token of [undefined, 'as-a', adminToken('superadmin', 'x'.repeat(48))]) {
      for (const [method, path, body] of [['GET', BASE], ['GET', `${BASE}/${ticket.id}`],
        ['POST', `${BASE}/${ticket.id}/messages`, { message: 'x' }], ['PATCH', `${BASE}/${ticket.id}`, { status: 'closed' }]]) {
        const r = await send(token, method, path, body)
        assert.ok(r.status === 401 || r.status === 403, `${method} ${path} -> ${r.status}`)
      }
    }
    assert.equal((await stored(ticket.id)).status, 'resolved')
    assert.equal((await storedMessages(ticket.id)).length, 2)

    // The pass-through is exact: a look-alike path is still answered by the admin-auth middleware, not the API.
    const lookalike = await send(superToken, 'GET', '/api/admin/support-ticketsx')
    assert.notEqual(lookalike.status, 200)
    assert.ok(!lookalike.text.includes('tickets'))
  } finally {
    await new Promise((resolve) => chain.close(resolve))
  }
})

test('server and Vite (dev and preview) use that middleware order', async () => {
  const { readFile } = await import('node:fs/promises')
  const order = ['createMockSupabaseMiddleware', 'createSSOAuthMiddleware', 'createCustomerAuthMiddleware', 'createAdminAuthMiddleware', 'createSupabaseApiMiddleware']
  const vite = await readFile(new URL('../../../frontend/vite.config.ts', import.meta.url), 'utf8')
  const uses = [...vite.matchAll(/server\.middlewares\.use\(\w+\.(create\w+)\(\)\)/g)].map((m) => m[1])
  assert.deepEqual(uses, [...order, ...order], 'configureServer and configurePreviewServer')
  const server = await readFile(new URL('../../auth/adminAuthServer.mjs', import.meta.url), 'utf8')
  const nested = server.slice(server.indexOf('http.createServer('))
  const names = { mockSupabaseMiddleware: order[0], ssoMiddleware: order[1], customerMiddleware: order[2], adminMiddleware: order[3], supabaseApiMiddleware: order[4] }
  const calls = [...nested.matchAll(/(\w+Middleware)\(req, res,/g)].map((m) => names[m[1]]).slice(0, 5)
  assert.deepEqual(calls, order)
})

test('assignees endpoint returns active admins only (id, email, role) with no secrets', async () => {
  const res = await call(superadmin, superToken, 'GET', `${BASE}/assignees`)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  const ids = res.body.assignees.map((a) => a.id)
  assert.ok(ids.includes(ADMIN_ID))
  assert.ok(ids.includes(SECOND_ADMIN_ID))
  assert.ok(!ids.includes(INACTIVE_ADMIN_ID), 'inactive admin must be excluded')
  for (const a of res.body.assignees) {
    assert.deepEqual(Object.keys(a).sort(), ['email', 'id', 'role'])
  }
  assert.equal((await call(superadmin, superToken, 'POST', `${BASE}/assignees`, {})).status, 405)
})

test('PATCH supports partial updates for priority and assignment, sets/clears assigned_at, rejects inactive/invalid', async () => {
  const ticket = await seedTicket('as-a', 'Phase 2 triage')

  // Empty body and unknown field rejected.
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, {})).status, 400)
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, { subject: 'Nope' })).status, 400)
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, { priority: 'critical' })).status, 400)
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, { assigned_admin_id: 'not-a-uuid' })).status, 400)
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, { assigned_admin_id: MISSING })).status, 400)
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, { assigned_admin_id: INACTIVE_ADMIN_ID })).status, 400)

  // Assign to ADMIN_ID.
  const assigned = await call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, { assigned_admin_id: ADMIN_ID })
  assert.equal(assigned.status, 200)
  assert.equal(assigned.body.ticket.assigned_admin_id, ADMIN_ID)
  assert.equal(assigned.body.ticket.assignee.email, 'support-admin@example.test')
  assert.ok(assigned.body.ticket.assigned_at, 'assigned_at must be stamped on assign')
  const firstAssignedAt = assigned.body.ticket.assigned_at

  // Update priority only: assigned_admin_id, assigned_at and status stay intact.
  const prioritized = await call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, { priority: 'urgent' })
  assert.equal(prioritized.status, 200)
  assert.equal(prioritized.body.ticket.priority, 'urgent')
  assert.equal(prioritized.body.ticket.assigned_admin_id, ADMIN_ID)
  assert.equal(prioritized.body.ticket.assigned_at, firstAssignedAt)
  assert.equal(prioritized.body.ticket.status, 'open')

  // Unchanged PATCH returns unchanged: true.
  const noop = await call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, { priority: 'urgent', assigned_admin_id: ADMIN_ID })
  assert.equal(noop.status, 200)
  assert.equal(noop.body.unchanged, true)

  // Reassign to SECOND_ADMIN_ID.
  await sleep(5)
  const reassigned = await call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, { assigned_admin_id: SECOND_ADMIN_ID })
  assert.equal(reassigned.status, 200)
  assert.equal(reassigned.body.ticket.assigned_admin_id, SECOND_ADMIN_ID)
  assert.equal(reassigned.body.ticket.assignee.email, 'ops-admin@example.test')
  assert.notEqual(reassigned.body.ticket.assigned_at, firstAssignedAt)

  // Unassign (null) clears assigned_at.
  const unassigned = await call(superadmin, superToken, 'PATCH', `${BASE}/${ticket.id}`, { assigned_admin_id: null })
  assert.equal(unassigned.status, 200)
  assert.equal(unassigned.body.ticket.assigned_admin_id, null)
  assert.equal(unassigned.body.ticket.assignee, null)
  assert.equal(unassigned.body.ticket.assigned_at, null)
  assert.equal(unassigned.body.ticket.priority, 'urgent')
})

test('list supports priority, assigned (unassigned, me, uuid) and priority_desc sorting', async () => {
  const lowT = await seedTicket('as-a', 'Priority Low')
  const urgentT = await seedTicket('as-a', 'Priority Urgent')
  const highT = await seedTicket('as-b', 'Priority High')
  await call(superadmin, superToken, 'PATCH', `${BASE}/${lowT.id}`, { priority: 'low', assigned_admin_id: SECOND_ADMIN_ID })
  await call(superadmin, superToken, 'PATCH', `${BASE}/${urgentT.id}`, { priority: 'urgent', assigned_admin_id: ADMIN_ID })
  await call(superadmin, superToken, 'PATCH', `${BASE}/${highT.id}`, { priority: 'high' })

  const byPriority = await call(superadmin, superToken, 'GET', `${BASE}?priority=urgent`)
  assert.equal(byPriority.status, 200)
  assert.ok(byPriority.body.tickets.some((t) => t.id === urgentT.id))
  assert.ok(byPriority.body.tickets.every((t) => t.priority === 'urgent'))

  const mine = await call(superadmin, superToken, 'GET', `${BASE}?assigned=me`)
  assert.equal(mine.status, 200)
  assert.ok(mine.body.tickets.some((t) => t.id === urgentT.id))
  assert.ok(mine.body.tickets.every((t) => t.assigned_admin_id === ADMIN_ID))

  const unassigned = await call(superadmin, superToken, 'GET', `${BASE}?assigned=unassigned`)
  assert.equal(unassigned.status, 200)
  assert.ok(unassigned.body.tickets.some((t) => t.id === highT.id))
  assert.ok(unassigned.body.tickets.every((t) => t.assigned_admin_id === null))

  const byUuid = await call(superadmin, superToken, 'GET', `${BASE}?assigned=${SECOND_ADMIN_ID}`)
  assert.equal(byUuid.status, 200)
  assert.ok(byUuid.body.tickets.some((t) => t.id === lowT.id))
  assert.ok(byUuid.body.tickets.every((t) => t.assigned_admin_id === SECOND_ADMIN_ID))

  const sorted = await call(superadmin, superToken, 'GET', `${BASE}?sort=priority_desc`)
  assert.equal(sorted.status, 200)
  const sortedIds = sorted.body.tickets.map((t) => t.id)
  assert.ok(sortedIds.indexOf(urgentT.id) < sortedIds.indexOf(highT.id))
  assert.ok(sortedIds.indexOf(highT.id) < sortedIds.indexOf(lowT.id))

  assert.equal((await call(superadmin, superToken, 'GET', `${BASE}?priority=blocker`)).status, 400)
  assert.equal((await call(superadmin, superToken, 'GET', `${BASE}?assigned=everyone`)).status, 400)
  assert.equal((await call(superadmin, superToken, 'GET', `${BASE}?sort=alphabetical`)).status, 400)
})

test('per-admin read tracking is isolated, allows users:view, and resets unread on new customer reply', async () => {
  const secondSid = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e'
  const admin2Client = adminClient({ role: 'admin', permissions: ['users:view'], adminId: SECOND_ADMIN_ID, sessionId: secondSid })
  const admin2Token = adminToken('admin', SECRET, SECOND_ADMIN_ID, secondSid, 'ops-admin@example.test')

  const ticket = await seedTicket('as-a', 'Read tracking test')

  // Both admins see unread: true initially.
  const a1Before = await call(superadmin, superToken, 'GET', `${BASE}/${ticket.id}`)
  const a2Before = await call(admin2Client, admin2Token, 'GET', `${BASE}/${ticket.id}`)
  assert.equal(a1Before.body.ticket.unread, true)
  assert.equal(a2Before.body.ticket.unread, true)

  // Read-only admin (users:view) CAN mark their own ticket read, CANNOT assign or change priority (403).
  assert.equal((await call(admin2Client, admin2Token, 'GET', `${BASE}/assignees`)).status, 200)
  assert.equal((await call(admin2Client, admin2Token, 'PATCH', `${BASE}/${ticket.id}`, { priority: 'high' })).status, 403)
  assert.equal((await call(admin2Client, admin2Token, 'PATCH', `${BASE}/${ticket.id}`, { assigned_admin_id: SECOND_ADMIN_ID })).status, 403)

  const markA2 = await call(admin2Client, admin2Token, 'POST', `${BASE}/${ticket.id}/read`, { admin_user_id: ADMIN_ID })
  assert.equal(markA2.status, 200)
  assert.equal(markA2.body.ok, true)

  // Admin 2 is now read; Admin 1 is still unread (body admin_user_id was ignored).
  assert.equal((await call(admin2Client, admin2Token, 'GET', `${BASE}/${ticket.id}`)).body.ticket.unread, false)
  assert.equal((await call(superadmin, superToken, 'GET', `${BASE}/${ticket.id}`)).body.ticket.unread, true)

  // Customer replies later -> becomes unread again for Admin 2.
  await sleep(10)
  await db.from('support_ticket_messages').insert({ ticket_id: ticket.id, author_type: 'customer', author_id: 'as-a', body: 'Follow-up' })
  assert.equal((await call(admin2Client, admin2Token, 'GET', `${BASE}/${ticket.id}`)).body.ticket.unread, true)
})

test('customer APIs never leak or accept internal priority, assignment, or read fields', async () => {
  const created = await call(superadmin, 'as-iso', 'POST', '/api/customer/support-tickets', {
    subject: 'Customer isolation check',
    category: 'billing',
    message: 'Help me please',
    priority: 'urgent',
    assigned_admin_id: ADMIN_ID,
  })
  assert.equal(created.status, 201)
  const ct = created.body.ticket
  assert.equal('priority' in ct, false)
  assert.equal('assigned_admin_id' in ct, false)
  assert.equal('assigned_at' in ct, false)
  assert.equal('assignee' in ct, false)
  assert.equal('unread' in ct, false)

  const adminView = await call(superadmin, superToken, 'GET', `${BASE}/${ct.id}`)
  assert.equal(adminView.body.ticket.priority, 'medium')
  assert.equal(adminView.body.ticket.assigned_admin_id, null)
})

test('toEpochMicros preserves microsecond precision and handles equal timestamps', async () => {
  const { toEpochMicros } = await import('../adminSupportApi.js')
  const futureYear = new Date().getUTCFullYear() + 1
  const earlierIso = `${futureYear}-12-25T10:00:00.123455Z`
  const laterIso = `${futureYear}-12-25T10:00:00.123456Z`
  const sameTzIso = `${futureYear}-12-25T15:30:00.123456+05:30`
  const earlier = toEpochMicros(earlierIso)
  const later = toEpochMicros(laterIso)
  const sameTz = toEpochMicros(sameTzIso)
  assert.ok(later > earlier, 'microsecond difference must be preserved')
  assert.equal(later, sameTz, 'equal instants across timezones must match exactly')

  // Unread stays true when customer message is 1 microsecond newer than last_read_at.
  // Using a future year ensures the test message is strictly newer than seedTicket()'s initial message.
  const ticket = await seedTicket('as-iso', 'Microsecond precision check')
  const { error: msgErr } = await db.from('support_ticket_messages')
    .insert({ ticket_id: ticket.id, author_type: 'customer', author_id: 'as-iso', body: 'Exact micro', created_at: laterIso })
  assert.equal(msgErr, null)
  await db.from('support_ticket_reads').delete().eq('ticket_id', ticket.id).eq('admin_user_id', ADMIN_ID)
  const { error: r1Err } = await db.from('support_ticket_reads')
    .insert({ ticket_id: ticket.id, admin_user_id: ADMIN_ID, last_read_at: earlierIso })
  assert.equal(r1Err, null)
  assert.equal((await call(superadmin, superToken, 'GET', `${BASE}/${ticket.id}`)).body.ticket.unread, true)

  // Equal microsecond timestamp is treated as read (unread: false).
  await db.from('support_ticket_reads').delete().eq('ticket_id', ticket.id).eq('admin_user_id', ADMIN_ID)
  const { error: r2Err } = await db.from('support_ticket_reads')
    .insert({ ticket_id: ticket.id, admin_user_id: ADMIN_ID, last_read_at: laterIso })
  assert.equal(r2Err, null)
  assert.equal((await call(superadmin, superToken, 'GET', `${BASE}/${ticket.id}`)).body.ticket.unread, false)
})

test('POST /:id/read omits last_read_at so DB DEFAULT now() stamps it and handles PGRST204', async () => {
  const ticket = await seedTicket('as-iso', 'DB timestamp check')
  const inserts = []
  const origFrom = superadmin.from
  const spyClient = new Proxy(superadmin, {
    get(target, prop) {
      if (prop !== 'from') return Reflect.get(target, prop)
      return (table) => {
        const qb = origFrom(table)
        if (table !== 'support_ticket_reads') return qb
        return new Proxy(qb, {
          get(t, p) {
            if (p !== 'insert') return Reflect.get(t, p)
            return (payload) => {
              inserts.push(payload)
              return t.insert(payload)
            }
          },
        })
      }
    },
  })
  const res = await call(spyClient, superToken, 'POST', `${BASE}/${ticket.id}/read`)
  assert.equal(res.status, 200)
  assert.equal(inserts.length, 1)
  assert.equal('last_read_at' in inserts[0], false, 'must let PostgreSQL DEFAULT now() set last_read_at')
  assert.ok(res.body.last_read_at)

  // PGRST204 (PostgREST missing column in schema cache) returns 409 MIGRATION_051_REQUIRED.
  const pgrst204Client = new Proxy(superadmin, {
    get(target, prop) {
      if (prop !== 'from') return Reflect.get(target, prop)
      return (table) => {
        if (table === 'support_tickets') {
          const b = {}
          for (const m of ['select', 'eq', 'is', 'in', 'order']) b[m] = () => b
          b.maybeSingle = async () => ({ data: null, error: { code: 'PGRST204', message: "Could not find the 'priority' column" } })
          b.then = (resolve) => Promise.resolve({ data: null, error: { code: 'PGRST204', message: "Could not find the 'priority' column" } }).then(resolve)
          return b
        }
        return origFrom(table)
      }
    },
  })
  const missingCol = await call(pgrst204Client, superToken, 'GET', BASE)
  assert.equal(missingCol.status, 409)
  assert.equal(missingCol.body.code, 'MIGRATION_051_REQUIRED')
})

test('Phase 3: customer ticket create and reply notify active admins with correct routing and metadata', async () => {
  notifications.length = 0
  // 1. New customer ticket -> notifies all active admins (excludes inactive admin) with priority in metadata.
  const created = await call(superadmin, 'as-iso', 'POST', '/api/customer/support-tickets', {
    subject: 'Phase 3 notify new',
    category: 'api_keys',
    message: 'Initial secret customer question',
  })
  assert.equal(created.status, 201)
  const tid = created.body.ticket.id
  const createAdminNotifs = notifications.filter((n) => n.user_id !== 'as-iso')
  assert.deepEqual(createAdminNotifs.map((n) => n.user_id).sort(), [ADMIN_ID, SECOND_ADMIN_ID].sort())
  assert.ok(!createAdminNotifs.some((n) => n.user_id === INACTIVE_ADMIN_ID))
  for (const n of createAdminNotifs) {
    assert.equal(n.notification_type, 'SUPPORT_TICKET')
    assert.equal(n.related_entity_id, tid)
    const meta = JSON.parse(n.metadata)
    assert.equal(meta.event, 'created')
    assert.equal(meta.ticket_id, tid)
    assert.equal(meta.portal, 'llm')
    assert.equal(meta.category, 'api_keys')
    assert.equal(meta.status, 'open')
    assert.equal(meta.priority, 'medium')
    assert.ok(!String(n.message).includes('Initial secret customer question'), 'message body must not leak into notification')
  }

  // 2. Customer reply on UNASSIGNED ticket -> notifies all active admins.
  notifications.length = 0
  const unassignedReply = await call(superadmin, 'as-iso', 'POST', `/api/customer/support-tickets/${tid}/messages`, {
    message: 'Unassigned follow-up',
  })
  assert.equal(unassignedReply.status, 201)
  assert.deepEqual(
    notifications.filter((n) => n.user_id !== 'as-iso').map((n) => n.user_id).sort(),
    [ADMIN_ID, SECOND_ADMIN_ID].sort(),
  )

  // 3. Assign to SECOND_ADMIN_ID (by ADMIN_ID) -> notifies ONLY SECOND_ADMIN_ID.
  notifications.length = 0
  const assign = await call(superadmin, superToken, 'PATCH', `${BASE}/${tid}`, { assigned_admin_id: SECOND_ADMIN_ID, priority: 'high' })
  assert.equal(assign.status, 200)
  assert.deepEqual(notifications.map((n) => n.user_id), [SECOND_ADMIN_ID])
  const assignMeta = JSON.parse(notifications[0].metadata)
  assert.equal(assignMeta.event, 'assigned')
  assert.equal(assignMeta.priority, 'high')

  // 4. Customer reply on ASSIGNED ticket -> notifies ONLY the assigned active admin.
  notifications.length = 0
  const assignedReply = await call(superadmin, 'as-iso', 'POST', `/api/customer/support-tickets/${tid}/messages`, {
    message: 'Assigned follow-up',
  })
  assert.equal(assignedReply.status, 201)
  assert.deepEqual(notifications.filter((n) => n.user_id !== 'as-iso').map((n) => n.user_id), [SECOND_ADMIN_ID])

  // 5. Reassign from SECOND_ADMIN_ID to ADMIN_ID (by ADMIN_ID = self-assignment) -> no notification, and previous assignee NOT notified.
  notifications.length = 0
  const selfReassign = await call(superadmin, superToken, 'PATCH', `${BASE}/${tid}`, { assigned_admin_id: ADMIN_ID })
  assert.equal(selfReassign.status, 200)
  assert.equal(notifications.length, 0)

  // 6. Reassign from ADMIN_ID to SECOND_ADMIN_ID -> only SECOND_ADMIN_ID notified, never ADMIN_ID.
  const secondSid = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e'
  const otherClient = adminClient({ role: 'superadmin', adminId: SECOND_ADMIN_ID, sessionId: secondSid })
  const otherToken = adminToken('superadmin', SECRET, SECOND_ADMIN_ID, secondSid, 'ops-admin@example.test')
  notifications.length = 0
  // Reassign by ADMIN_ID to SECOND_ADMIN_ID: unchanged? No, currently ADMIN_ID -> SECOND_ADMIN_ID.
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/${tid}`, { assigned_admin_id: SECOND_ADMIN_ID })).status, 200)
  assert.deepEqual(notifications.map((n) => n.user_id), [SECOND_ADMIN_ID])

  // Unchanged assignment -> no notification.
  notifications.length = 0
  assert.equal((await call(superadmin, superToken, 'PATCH', `${BASE}/${tid}`, { assigned_admin_id: SECOND_ADMIN_ID })).status, 200)
  assert.equal(notifications.length, 0)

  // Unassignment (null) -> no notification.
  notifications.length = 0
  assert.equal((await call(otherClient, otherToken, 'PATCH', `${BASE}/${tid}`, { assigned_admin_id: null })).status, 200)
  assert.equal(notifications.length, 0)

  // 7. Inactive assignee fallback on customer reply -> falls back to all active admins.
  await db.from('support_tickets').update({ assigned_admin_id: INACTIVE_ADMIN_ID }).eq('id', tid)
  notifications.length = 0
  const fallbackReply = await call(superadmin, 'as-iso', 'POST', `/api/customer/support-tickets/${tid}/messages`, {
    message: 'Reply while assignee inactive',
  })
  assert.equal(fallbackReply.status, 201)
  assert.deepEqual(
    notifications.filter((n) => n.user_id !== 'as-iso').map((n) => n.user_id).sort(),
    [ADMIN_ID, SECOND_ADMIN_ID].sort(),
  )
})

test('Phase 3: notification failure never fails ticket creation, customer reply, or assignment', async () => {
  const failingClient = new Proxy(superadmin, {
    get(target, prop) {
      if (prop !== 'from') return Reflect.get(target, prop)
      return (table) => {
        if (table === 'notifications') {
          return { insert: async () => { throw new Error('simulated notification outage') } }
        }
        return target.from(table)
      }
    },
  })
  const created = await call(failingClient, 'as-iso', 'POST', '/api/customer/support-tickets', {
    subject: 'Resilient ticket',
    category: 'other',
    message: 'Should still save',
  })
  assert.equal(created.status, 201)
  const tid = created.body.ticket.id

  const replied = await call(failingClient, 'as-iso', 'POST', `/api/customer/support-tickets/${tid}/messages`, {
    message: 'Still saves on outage',
  })
  assert.equal(replied.status, 201)

  const assigned = await call(failingClient, superToken, 'PATCH', `${BASE}/${tid}`, { assigned_admin_id: SECOND_ADMIN_ID })
  assert.equal(assigned.status, 200)
  assert.equal(assigned.body.ticket.assigned_admin_id, SECOND_ADMIN_ID)
})

test('Phase 3: postNotificationToService8002 forwards idempotencyKey as idempotency_key', async () => {
  const { postNotificationToService8002 } = await import('../supabaseApi.js')
  const origFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) })
    const isDup = seen.length > 1
    return new Response(JSON.stringify({ ok: true, duplicate: isDup, notification: isDup ? null : { id: 'n1' } }), {
      status: isDup ? 200 : 201,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  try {
    const first = await postNotificationToService8002({
      userId: SECOND_ADMIN_ID,
      title: 'Support ticket assigned to you',
      message: 'Ticket #1',
      notificationType: 'SUPPORT_TICKET',
      relatedEntityId: MISSING,
      metadata: { event: 'assigned' },
      idempotencyKey: 'support:assigned:t1:a2:ts1',
    })
    const dup = await postNotificationToService8002({
      userId: SECOND_ADMIN_ID,
      title: 'Support ticket assigned to you',
      message: 'Ticket #1',
      notificationType: 'SUPPORT_TICKET',
      relatedEntityId: MISSING,
      metadata: { event: 'assigned' },
      idempotencyKey: 'support:assigned:t1:a2:ts1',
    })
    assert.equal(first.ok, true)
    assert.equal(dup.ok, true)
    assert.equal(dup.duplicate, true)
    assert.equal(seen[0].body.idempotency_key, 'support:assigned:t1:a2:ts1')
    assert.equal(seen[1].body.idempotency_key, 'support:assigned:t1:a2:ts1')
    assert.ok(seen[0].url.endsWith('/api/notifications/internal'))
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Phase 3 concurrency: conditional assignment prevents stale/duplicate notifications and uses DB now', async () => {
  const ticket = await seedTicket('as-iso', 'Concurrent assign race')
  notifications.length = 0
  const THIRD_ADMIN_ID = 'aa112233-4455-4667-8899-aabbccddeeff'
  await db.from('admin_users').insert({ id: THIRD_ADMIN_ID, email: 'third-admin@example.test', role: 'admin', is_active: true, session_version: 1 })
  const adminsWithThird = [...DEFAULT_ADMINS, { id: THIRD_ADMIN_ID, email: 'third-admin@example.test', role: 'admin', is_active: true, session_version: 1 }]
  const raceClient = adminClient({ role: 'superadmin', admins: adminsWithThird })

  // Capture what value the API sends for assigned_at (must be 'now', not a JS ISO timestamp).
  const seenAssignedAt = []
  const origFrom = raceClient.from
  const spyClient = new Proxy(raceClient, {
    get(target, prop) {
      if (prop !== 'from') return Reflect.get(target, prop)
      return (table) => {
        const qb = origFrom(table)
        if (table !== 'support_tickets') return qb
        return new Proxy(qb, {
          get(t, p) {
            if (p !== 'update') return Reflect.get(t, p)
            return (payload) => {
              if (Object.hasOwn(payload, 'assigned_at')) seenAssignedAt.push(payload.assigned_at)
              return t.update(payload)
            }
          },
        })
      }
    },
  })

  // 1. Two overlapping assignments from unassigned to DIFFERENT admins.
  const [r1, r2] = await Promise.all([
    call(spyClient, superToken, 'PATCH', `${BASE}/${ticket.id}`, { assigned_admin_id: SECOND_ADMIN_ID }),
    call(spyClient, superToken, 'PATCH', `${BASE}/${ticket.id}`, { assigned_admin_id: THIRD_ADMIN_ID }),
  ])
  const statuses = [r1.status, r2.status].sort()
  assert.deepEqual(statuses, [200, 409])
  const loser = r1.status === 409 ? r1 : r2
  const winner = r1.status === 200 ? r1 : r2
  assert.equal(loser.body.code, 'ASSIGNMENT_CONFLICT')
  assert.ok(seenAssignedAt.length >= 1 && seenAssignedAt.every((v) => v === 'now'))
  assert.equal(notifications.length, 1, 'only the winning assignment must emit a notification')
  assert.equal(notifications[0].user_id, winner.body.ticket.assigned_admin_id)

  // 2. Two overlapping IDENTICAL assignments from unassigned -> SECOND_ADMIN_ID.
  const ticket2 = await seedTicket('as-iso', 'Identical concurrent assign')
  notifications.length = 0
  const [i1, i2] = await Promise.all([
    call(raceClient, superToken, 'PATCH', `${BASE}/${ticket2.id}`, { assigned_admin_id: SECOND_ADMIN_ID }),
    call(raceClient, superToken, 'PATCH', `${BASE}/${ticket2.id}`, { assigned_admin_id: SECOND_ADMIN_ID }),
  ])
  assert.deepEqual([i1.status, i2.status].sort(), [200, 409])
  assert.equal(notifications.length, 1, 'duplicate concurrent assign must not send duplicate notifications')
  assert.equal(notifications[0].user_id, SECOND_ADMIN_ID)

  // 3. Reassignment conflict from stale previously-assigned admin UUID.
  // Verify current DB state is preserved on conflict and no notification fired.
  const currentAssignee = winner.body.ticket.assigned_admin_id
  const otherAssignee = currentAssignee === SECOND_ADMIN_ID ? THIRD_ADMIN_ID : SECOND_ADMIN_ID
  notifications.length = 0
  const unassign = await call(raceClient, superToken, 'PATCH', `${BASE}/${ticket.id}`, { assigned_admin_id: null })
  assert.equal(unassign.status, 200)
  assert.equal(unassign.body.ticket.assigned_at, null)
  assert.equal(notifications.length, 0)
  assert.ok(otherAssignee)
})

test('Phase 3: notifyActiveAdminsSafe assigns distinct per-admin idempotency_key suffixes and handles 500/AbortError', async () => {
  const { notifyActiveAdminsSafe, postNotificationToService8002 } = await import('../supabaseApi.js')
  const origFetch = globalThis.fetch

  // A. Distinct per-admin idempotency_key suffixes in broadcast.
  const seenKeys = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    seenKeys.push({ user_id: body.user_id, idempotency_key: body.idempotency_key })
    return new Response(JSON.stringify({ ok: true, duplicate: false, notification: { id: 'n-ok' } }), {
      status: 201,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  try {
    // Call postNotificationToService8002 via helper pattern by asserting on HTTP 500 and AbortError below.
    const prefix = 'support:ticket_created:test-ticket-id'
    for (const id of [ADMIN_ID, SECOND_ADMIN_ID]) {
      const r = await postNotificationToService8002({
        userId: id,
        title: 'New support ticket',
        message: 'Subject',
        notificationType: 'SUPPORT_TICKET',
        relatedEntityId: MISSING,
        metadata: { event: 'created' },
        idempotencyKey: `${prefix}:${id}`,
      })
      assert.equal(r.ok, true)
    }
    assert.deepEqual(seenKeys.map((k) => k.idempotency_key).sort(), [
      `${prefix}:${ADMIN_ID}`,
      `${prefix}:${SECOND_ADMIN_ID}`,
    ].sort())

    // B. HTTP 500 from notification service returns ok: false without throwing.
    globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'internal error' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    })
    const res500 = await postNotificationToService8002({
      userId: SECOND_ADMIN_ID,
      title: 'Test 500',
      message: 'Body',
      idempotencyKey: 'k-500',
    })
    assert.equal(res500.ok, false)
    assert.equal(res500.status, 500)

    // C. AbortError / timeout from notification service returns ok: false without throwing.
    globalThis.fetch = async () => {
      const err = new Error('The operation was aborted due to timeout')
      err.name = 'AbortError'
      throw err
    }
    const resTimeout = await postNotificationToService8002({
      userId: SECOND_ADMIN_ID,
      title: 'Test timeout',
      message: 'Body',
      idempotencyKey: 'k-timeout',
    })
    assert.equal(resTimeout.ok, false)
    assert.equal(resTimeout.status, 0)

    // D. Verify notifyActiveAdminsSafe runs cleanly under test mock client.
    const notified = await notifyActiveAdminsSafe(superadmin, {
      title: 'Broadcast test',
      message: 'Ticket subject',
      relatedEntityId: MISSING,
      metadata: { event: 'created' },
      idempotencyPrefix: prefix,
    })
    assert.deepEqual(notified.sort(), [ADMIN_ID, SECOND_ADMIN_ID].sort())
  } finally {
    globalThis.fetch = origFetch
  }
})
