// Demo sign-in for local development while AWS Cognito is unavailable (Python side: backend/demo_auth.py).
// Tokens are HS256, shaped like Cognito ID tokens (same iss/aud/token_use) so the frontend and services treat
// them as customer sessions. Accepted only when INFERXE_DEMO_AUTH=1, INFERXE_DEMO_AUTH_SECRET has 32+
// characters and no environment variable marks production or staging.
// Demo users: INFERXE_DEMO_USERS='[{"email":"…","passwordHash":"scrypt$…"}]', each with their own password.
// Add or change one with: node backend/scripts/add-demo-user.mjs <email> <password>
// Shared password for every existing customer: INFERXE_DEMO_SHARED_PASSWORD_HASH (set with --shared <password>).
import crypto from 'node:crypto'

export const DEMO_KID = 'inferxe-demo'
const TOKEN_TTL_SECONDS = 12 * 60 * 60 // shortcut: no refresh token, so users sign in again after 12 hours
const BLOCKED_ENVS = new Set(['production', 'prod', 'staging'])

const b64url = (input) => Buffer.from(input).toString('base64url')
const secret = () => String(process.env.INFERXE_DEMO_AUTH_SECRET || '').trim()
const sign = (data) => crypto.createHmac('sha256', secret()).update(data).digest('base64url')

export function isDemoAuthEnabled() {
  if (String(process.env.INFERXE_DEMO_AUTH || '').trim() !== '1' || secret().length < 32) return false
  return !['INFERXE_ENV', 'APP_ENV', 'ENVIRONMENT', 'NODE_ENV'].some((name) =>
    BLOCKED_ENVS.has(String(process.env[name] || '').trim().toLowerCase())
  )
}

function demoUsers() {
  try {
    const users = JSON.parse(process.env.INFERXE_DEMO_USERS || '[]')
    return Array.isArray(users) ? users : []
  } catch {
    console.error('[demo-auth] INFERXE_DEMO_USERS is not valid JSON.')
    return []
  }
}

function safeEqual(a, b) {
  const left = crypto.createHash('sha256').update(String(a)).digest()
  const right = crypto.createHash('sha256').update(String(b)).digest()
  return crypto.timingSafeEqual(left, right)
}

export function hashDemoPassword(password) {
  const salt = crypto.randomBytes(16).toString('base64url')
  return `scrypt$${salt}$${crypto.scryptSync(String(password), salt, 32).toString('base64url')}`
}

function checkDemoPassword(password, stored) {
  const [kind, salt, hash] = String(stored || '').split('$')
  if (kind !== 'scrypt' || !salt || !hash) return false
  const expected = Buffer.from(hash, 'base64url')
  const actual = crypto.scryptSync(String(password ?? ''), salt, expected.length || 32)
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

/**
 * A signed demo ID token for a listed email with its own password, or any existing customer's email with the
 * shared password; otherwise null.
 * `findCustomer(email)` returns the existing customer `{ sub, name }`: only existing accounts can sign in, and the
 * saved name goes into the token because profile sync writes the token's name back to the profile.
 */
export async function issueDemoToken(email, password, findCustomer) {
  if (!isDemoAuthEnabled()) return null
  const cleanEmail = String(email || '').trim().toLowerCase()
  const entry = demoUsers().find((u) => String(u?.email || '').trim().toLowerCase() === cleanEmail)
  const ownOk = checkDemoPassword(password, entry?.passwordHash)
  if (!cleanEmail || !(ownOk || checkDemoPassword(password, process.env.INFERXE_DEMO_SHARED_PASSWORD_HASH))) return null
  const user = await findCustomer(cleanEmail)
  if (!user?.sub) return null

  const region = process.env.AWS_COGNITO_REGION || process.env.COGNITO_REGION || process.env.VITE_COGNITO_REGION || 'ap-south-1'
  const pool = process.env.AWS_COGNITO_USER_POOL_ID || process.env.COGNITO_USER_POOL_ID || process.env.VITE_COGNITO_USER_POOL_ID || ''
  const now = Math.floor(Date.now() / 1000)
  const payload = {
    sub: String(user.sub),
    email: cleanEmail,
    email_verified: true,
    name: user.name || cleanEmail.split('@')[0],
    token_use: 'id',
    iss: `https://cognito-idp.${String(region).trim()}.amazonaws.com/${String(pool).trim()}`,
    aud: String(process.env.AWS_COGNITO_CLIENT_ID || process.env.COGNITO_CLIENT_ID || process.env.VITE_COGNITO_CLIENT_ID || '').trim(),
    'cognito:username': cleanEmail,
    iat: now,
    exp: now + TOKEN_TTL_SECONDS,
  }
  const data = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: DEMO_KID }))}.${b64url(JSON.stringify(payload))}`
  return `${data}.${sign(data)}`
}

/**
 * Claims of a valid demo token; null when demo mode is off or the token is not a demo token.
 * Throws for a demo token that is forged, expired or malformed.
 */
export function verifyDemoToken(token) {
  if (!isDemoAuthEnabled() || typeof token !== 'string') return null
  const parts = token.trim().split('.')
  if (parts.length !== 3) return null
  let header
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (header?.kid !== DEMO_KID) return null
  if (header.alg !== 'HS256' || !safeEqual(parts[2], sign(`${parts[0]}.${parts[1]}`))) {
    throw new Error('Invalid demo sign-in token.')
  }
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  if (claims.token_use !== 'id' || !claims.sub || !claims.email || !(claims.exp > Date.now() / 1000)) {
    throw new Error('Demo sign-in token is expired or incomplete.')
  }
  return claims
}
