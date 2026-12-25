import { createClient } from '@libsql/client'
import { and, eq, lt } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/libsql'
import { generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createDrizzleAdapter } from '../adapters/drizzle.js'
import {
  completeTotpLogin, confirmPasswordReset, createMagicLink, createPasswordResetToken, enableTotp, loginWithPassword, pendingMfaKey, pendingMfaUser, replacePassword,
  signupWithPassword, startTotpSetup, startSession, validateRequest, verifyBackupCode, verifyMagicLink,
} from '../adapters/framework/operations.js'
import type { DatabaseAdapter } from '../adapters/types.js'
import { hashPassword, rehashPassword } from '../core/hash-password.js'
import { signPendingMfa } from '../core/totp-crypto.js'
import { generateTotpCode } from '../core/totp.js'
import * as schema from '../schema/drizzle-sqlite.js'

// On a real database, because "used twice at the same moment" is decided there.
const SECRET = 'test-secret-at-least-32-characters-long'
const PASSWORD = 'correct horse battery'
let db: DatabaseAdapter
let serial = 0
// password hashing is slow on purpose, and slower while other tests run
vi.setConfig({ testTimeout: 20_000 })

beforeAll(async () => {
  const client = createClient({ url: ':memory:' })
  for (const statement of await generateSQLiteMigration(await generateSQLiteDrizzleJson({}), await generateSQLiteDrizzleJson({ ...schema }))) await client.execute(statement)
  db = createDrizzleAdapter(drizzle(client), schema.authSchema, eq, and, lt)
}, 60_000)

async function user() {
  const email = `once${++serial}@example.com`
  const r = await signupWithPassword(db, 'ip', email, PASSWORD)
  if (!r.ok) throw new Error(r.error)
  return r.data.user
}
async function resetToken(email: string) {
  const r = await createPasswordResetToken(db, email)
  if (!r.ok) throw new Error(r.error)
  return r.data.token
}
const wins = async (work: () => Promise<{ ok: boolean }>) => (await Promise.all([1, 2, 3].map(work))).filter(r => r.ok).length
const loginError = async (email: string, ip: string, password: string) => {
  const r = await loginWithPassword(db, ip, email, password)
  return r.ok ? 'ok' : r.error
}

describe('codes and links work once, also at the same moment', () => {
  it('reset links and magic links', async () => {
    const { email } = await user()
    const token = await resetToken(email)
    expect(await wins(() => confirmPasswordReset(db, token, 'another good one'))).toBe(1)
    const link = await createMagicLink(db, email)
    if (!link.ok) throw new Error(link.error)
    expect(await wins(() => verifyMagicLink(db, link.data.token))).toBe(1)
  })

  it('authenticator and backup codes', async () => {
    const u = await user()
    const setup = await startTotpSetup(db, u, SECRET, 'app')
    if (!setup.ok) throw new Error(setup.error)
    const code = (step: number) => generateTotpCode(setup.data.secret, Date.now() + step * 30_000)
    const on = await enableTotp(db, SECRET, u.id, setup.data.setupToken, code(-1))
    if (!on.ok) throw new Error(on.error)
    expect(await wins(() => completeTotpLogin(db, SECRET, u, code(1)))).toBe(1)
    expect(await wins(() => verifyBackupCode(db, u, on.data.backupCodes[0]!))).toBe(1)
  })
})

describe('password reset', () => {
  it('ends older links, lifts the lock and keeps the link when the password is too short', async () => {
    const { id, email } = await user()
    const [older, newer] = [await resetToken(email), await resetToken(email)]
    for (let i = 0; i < 10; i++) await loginError(email, `a${i}`, 'wrong')
    expect(await loginError(email, 'b', PASSWORD)).toBe('account-locked')
    expect(await confirmPasswordReset(db, newer, 'short')).toEqual({ ok: false, error: 'password-length' })
    expect((await confirmPasswordReset(db, newer, 'a new password')).ok).toBe(true)
    expect(await loginError(email, 'c', 'a new password')).toBe('ok')
    expect((await confirmPasswordReset(db, older, 'attackers choice')).ok).toBe(false)
    expect((await db.findUserById(id))!.lockedAt).toBeNull()
  })
})

describe('links', () => {
  it('go to the address of the account, not to a look-alike', async () => {
    await signupWithPassword(db, 'ip', 'kim@example.com', PASSWORD)
    // the first letter is the Kelvin sign, which is a plain k in lower case
    for (const create of [createPasswordResetToken, createMagicLink]) {
      expect(await create(db, '\u212Aim@example.com')).toMatchObject({ ok: true, data: { email: 'kim@example.com' } })
    }
  })
})

describe('login answers', () => {
  it('are the same with and without an account, also when locked', async () => {
    const { email } = await user()
    const answers = async (address: string) => {
      const list = []
      for (let i = 0; i < 12; i++) list.push(await loginError(address, `${address}${i}`, 'wrong'))
      return list
    }
    const known = await answers(email)
    expect(known).toEqual(await answers('nobody@example.com'))
    expect(known.at(-1)).toBe('account-locked')
  })

  it('do not open a locked account, and a lock that is over starts a new count', async () => {
    const { id, email } = await user()
    await db.updateUser(id, { failedLoginAttempts: 10, lockedAt: new Date(Date.now() + 60_000) })
    expect(await loginError(email, 'x', PASSWORD)).toBe('invalid-credentials')
    await db.updateUser(id, { lockedAt: new Date(Date.now() - 1000) })
    expect(await loginError(email, 'y', 'wrong')).toBe('invalid-credentials')
    expect(await loginError(email, 'z', PASSWORD)).toBe('ok')
  })
})

describe('signup', () => {
  it('checks the address and the length of the password', async () => {
    const attempt = async (email: string, password: string) => signupWithPassword(db, 'ip', email, password)
    for (const bad of ['nope', 'a@b@c.io', 'a b@c.io', `${'a'.repeat(250)}@c.io`]) expect(await attempt(bad, PASSWORD)).toMatchObject({ status: 400, error: 'email-invalid' })
    for (const bad of ['1234567', 'x'.repeat(129)]) expect(await attempt('len@example.com', bad)).toMatchObject({ status: 400, error: 'password-length' })
  })
})

it('a login with the old password that is under way during a change does not stay signed in', async () => {
  const created = await signupWithPassword(db, '1', 'race@example.com', 'the old password')
  if (!created.ok) throw new Error(created.error)
  const passwordHash = await hashPassword('the new password')
  const { createSession } = db
  // the password changes after the login checked the old one, and the server stops before it ends the sessions
  db.createSession = async session => {
    db.createSession = createSession
    await createSession(session)
    await db.updateUser(created.data.user.id, { passwordHash })
  }
  const late = await loginWithPassword(db, '1', 'race@example.com', 'the old password')
  expect(late.ok && (await validateRequest(db, late.data.token))).toBeNull()
  const next = await loginWithPassword(db, '1', 'race@example.com', 'the new password')
  expect(next.ok && (await validateRequest(db, next.data.token))).toBeTruthy()

  // the same password with newer parameters keeps everyone signed in
  await db.updateUser(created.data.user.id, { passwordHash: await rehashPassword(passwordHash, 'the new password') })
  expect(next.ok && (await validateRequest(db, next.data.token))).toBeTruthy()
})

it('a changed password also ends logins that still wait for a code', async () => {
  const u = await user()
  const cookie = signPendingMfa(u.id, pendingMfaKey(SECRET, u))
  expect((await pendingMfaUser(db, cookie, SECRET))?.id).toBe(u.id)
  await replacePassword(db, u.id, { passwordHash: await hashPassword('the new password') })
  expect(await pendingMfaUser(db, cookie, SECRET)).toBeNull()
  expect(await pendingMfaUser(db, undefined, SECRET)).toBeNull()
})

it('a signup works when only the answer of the database was lost', async () => {
  const { createUser } = db
  db.createUser = async data => {
    db.createUser = createUser
    await createUser(data)
    throw new Error('connection lost')
  }
  expect((await signupWithPassword(db, 'ip', 'lost@example.com', PASSWORD)).ok).toBe(true)
  expect(await signupWithPassword(db, 'ip', 'lost@example.com', PASSWORD)).toMatchObject({ error: 'email-taken' })
})

it('a password change that fails leaves the one who asked signed in', async () => {
  const u = await user()
  const { token, session } = await startSession(db, u)
  const other = await startSession(db, u)
  const { updateUser } = db
  db.updateUser = async () => {
    db.updateUser = updateUser
    throw new Error('connection lost')
  }
  await expect(replacePassword(db, u.id, { passwordHash: 'new' }, session.id)).rejects.toThrow('connection lost')
  expect(await validateRequest(db, token)).toMatchObject({ extended: false })
  expect(await validateRequest(db, other.token)).toBeNull()
})
