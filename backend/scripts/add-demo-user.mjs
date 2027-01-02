// Add or update a customer's own demo sign-in password in backend/.env (dev only, while Cognito is unavailable).
// Usage: node backend/scripts/add-demo-user.mjs <email> <password>
// Only the scrypt hash is stored. The email must belong to an existing customer account to sign in.
// Remove a user with: node backend/scripts/add-demo-user.mjs --remove <email>
// One password for every existing customer: node backend/scripts/add-demo-user.mjs --shared <password>
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hashDemoPassword } from '../lib/demoAuth.js'

const ENV_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../.env')
const args = process.argv.slice(2)

if (args[0] === '--shared') {
  if (String(args[1] || '').length < 8) {
    console.error('Usage: node backend/scripts/add-demo-user.mjs --shared <password (8+ characters)>')
    process.exit(1)
  }
  const text = readFileSync(ENV_PATH, 'utf8')
  const shared = /^INFERXE_DEMO_SHARED_PASSWORD_HASH=.*$/m
  const newLine = `INFERXE_DEMO_SHARED_PASSWORD_HASH='${hashDemoPassword(args[1])}'`
  writeFileSync(ENV_PATH, shared.test(text) ? text.replace(shared, newLine) : `${text.trimEnd()}\n${newLine}\n`)
  console.log('Saved the shared demo password for all existing customers. Restart the dev servers to apply.')
  process.exit(0)
}
const remove = args[0] === '--remove'
const [rawEmail, password] = remove ? args.slice(1) : args
const email = String(rawEmail || '').trim().toLowerCase()

if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || (!remove && String(password || '').length < 8)) {
  console.error('Usage: node backend/scripts/add-demo-user.mjs <email> <password (8+ characters)>')
  console.error('       node backend/scripts/add-demo-user.mjs --remove <email>')
  process.exit(1)
}

const text = readFileSync(ENV_PATH, 'utf8')
const line = /^INFERXE_DEMO_USERS=(.*)$/m
const current = text.match(line)?.[1]?.trim().replace(/^'(.*)'$/s, '$1') || '[]'
let users
try {
  users = JSON.parse(current)
  if (!Array.isArray(users)) throw new Error('not a list')
} catch {
  console.error('INFERXE_DEMO_USERS in backend/.env is not a valid JSON list; fix it by hand first.')
  process.exit(1)
}

users = users.filter((u) => String(u?.email || '').trim().toLowerCase() !== email)
if (!remove) users.push({ email, passwordHash: hashDemoPassword(password) })
const newLine = `INFERXE_DEMO_USERS='${JSON.stringify(users)}'`
writeFileSync(ENV_PATH, line.test(text) ? text.replace(line, newLine) : `${text.trimEnd()}\n${newLine}\n`)
console.log(`${remove ? 'Removed' : 'Saved'} demo sign-in for ${email}. Restart the dev servers to apply.`)
