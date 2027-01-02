import './support/networkGuard.mjs'  // test isolation guard: must stay the first import (tests/testSafety.test.mjs checks)
import test from 'node:test'
import assert from 'node:assert/strict'
import { issueDemoToken, verifyDemoToken, isDemoAuthEnabled, hashDemoPassword } from '../lib/demoAuth.js'

const SUB = '11111111-2222-3333-4444-555555555555'
const OTHER = '99999999-8888-7777-6666-555555555555'
const KEYS = ['INFERXE_DEMO_AUTH', 'INFERXE_DEMO_AUTH_SECRET', 'INFERXE_DEMO_USERS', 'INFERXE_DEMO_SHARED_PASSWORD_HASH', 'INFERXE_ENV', 'APP_ENV', 'ENVIRONMENT', 'NODE_ENV']
const CUSTOMERS = { 'demo@example.com': { sub: SUB, name: 'Demo User' }, 'teammate@example.com': { sub: OTHER, name: 'Team Mate' } }
const lookup = async (email) => CUSTOMERS[email] || null

async function withEnv(values, fn) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
  for (const k of KEYS) delete process.env[k]
  Object.assign(process.env, values)
  try {
    return await fn()
  } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

const ON = {
  INFERXE_DEMO_AUTH: '1',
  INFERXE_DEMO_AUTH_SECRET: 'x'.repeat(40),
  INFERXE_DEMO_USERS: JSON.stringify([
    { email: 'demo@example.com', passwordHash: hashDemoPassword('demo-pass') },
    { email: 'teammate@example.com', passwordHash: hashDemoPassword('teammate-pass') },
    { email: 'stranger@example.com', passwordHash: hashDemoPassword('stranger-pass') },
  ]),
}

test('demo sign-in is off unless flag and a long secret are set', async () => {
  await withEnv({}, () => assert.equal(isDemoAuthEnabled(), false))
  await withEnv({ ...ON, INFERXE_DEMO_AUTH_SECRET: 'short' }, () => assert.equal(isDemoAuthEnabled(), false))
  await withEnv(ON, () => assert.equal(isDemoAuthEnabled(), true))
})

test('demo sign-in is refused in production and staging', async () => {
  for (const [name, value] of [['INFERXE_ENV', 'production'], ['NODE_ENV', 'production'], ['APP_ENV', 'staging']]) {
    await withEnv({ ...ON, [name]: value }, async () => {
      assert.equal(isDemoAuthEnabled(), false)
      assert.equal(await issueDemoToken('demo@example.com', 'demo-pass', lookup), null)
    })
  }
})

test('each person signs in only with their own password', async () => {
  await withEnv(ON, async () => {
    const mine = verifyDemoToken(await issueDemoToken(' Demo@Example.com ', 'demo-pass', lookup))
    assert.equal(mine.sub, SUB)
    assert.equal(mine.name, 'Demo User') // the saved profile name, so sign-in never renames anyone
    assert.equal(verifyDemoToken(await issueDemoToken('teammate@example.com', 'teammate-pass', lookup)).sub, OTHER)
    assert.equal(await issueDemoToken('demo@example.com', 'teammate-pass', lookup), null) // someone else's password
    assert.equal(await issueDemoToken('demo@example.com', 'wrong', lookup), null)
    assert.equal(await issueDemoToken('unlisted@example.com', 'demo-pass', lookup), null)
    assert.equal(await issueDemoToken('stranger@example.com', 'stranger-pass', lookup), null) // listed, no account
  })
})

test('passwords are stored only as salted hashes', () => {
  const a = hashDemoPassword('same-password')
  assert.match(a, /^scrypt\$/)
  assert.ok(!a.includes('same-password'))
  assert.notEqual(a, hashDemoPassword('same-password'))
})

test('forged demo tokens are rejected and non-demo tokens are ignored', async () => {
  await withEnv(ON, async () => {
    const [h, p] = (await issueDemoToken('demo@example.com', 'demo-pass', lookup)).split('.')
    assert.throws(() => verifyDemoToken(`${h}.${p}.forged`))
    const otherHeader = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'cognito' })).toString('base64url')
    assert.equal(verifyDemoToken(`${otherHeader}.${p}.sig`), null)
  })
  // A token issued while demo mode was on is not accepted once it is off.
  const token = await withEnv(ON, () => issueDemoToken('demo@example.com', 'demo-pass', lookup))
  await withEnv({}, () => assert.equal(verifyDemoToken(token), null))
})

test('shared password works for every existing customer, never for unknown emails', async () => {
  await withEnv({ ...ON, INFERXE_DEMO_SHARED_PASSWORD_HASH: hashDemoPassword('team-shared-pass') }, async () => {
    assert.equal(verifyDemoToken(await issueDemoToken('teammate@example.com', 'team-shared-pass', lookup)).sub, OTHER)
    assert.equal(verifyDemoToken(await issueDemoToken('demo@example.com', 'team-shared-pass', lookup)).sub, SUB)
    assert.equal(verifyDemoToken(await issueDemoToken('demo@example.com', 'demo-pass', lookup)).sub, SUB) // own still works
    assert.equal(await issueDemoToken('nobody@example.com', 'team-shared-pass', lookup), null) // no account
    assert.equal(await issueDemoToken('teammate@example.com', 'wrong-pass', lookup), null)
  })
  await withEnv(ON, async () => assert.equal(await issueDemoToken('teammate@example.com', 'team-shared-pass', lookup), null))
})
