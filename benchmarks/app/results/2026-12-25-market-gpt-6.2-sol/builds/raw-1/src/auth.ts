import { Router, type Request, type Response } from 'express'
import { and, eq, gt, ne } from 'drizzle-orm'
import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { db } from './db/index'
import { sessions, tokens, users } from './db/schema'
import { HttpError, body, cookieOptions, digest, emailAddress, fail, findSession, publicUser, randomToken, route, signedIn } from './http'
import { sendMail } from './mailer'

export const auth = Router()
const derive = promisify(scrypt)
const minute = 60_000
const day = 1440 * minute
const base32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const attemptWindows = new Map<string, { count: number; expires: number }>()
const sensitivePaths = ['/signup', '/login', '/totp/verify', '/totp/backup', '/totp/enable',
  '/password-reset/request', '/password-reset/confirm']

setInterval(() => {
  const now = Date.now()
  for (const [key, window] of attemptWindows) {
    if (window.expires <= now) attemptWindows.delete(key)
  }
}, minute).unref()

function validPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024
}

async function encodePassword(password: string, salt = randomBytes(16).toString('hex')) {
  return salt + ':' + (await derive(password, salt, 64) as Buffer).toString('hex')
}

function equal(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function makeSecret() {
  const key = randomBytes(20)
  let secret = ''
  for (let i = 0; i < key.length * 8; i += 5) {
    const offset = i % 8
    const index = Math.floor(i / 8)
    const pair = (key[index] << 8) | (key[index + 1] ?? 0)
    secret += base32[(pair >> (11 - offset)) & 31]
  }
  return secret
}

function validTotp(secret: string, code: unknown) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return false
  const key = Buffer.alloc(20)
  for (let i = 0; i < secret.length; i++) {
    const symbol = base32.indexOf(secret[i])
    for (let bit = 0; bit < 5; bit++) {
      const position = i * 5 + bit
      key[Math.floor(position / 8)] |= ((symbol >> (4 - bit)) & 1) << (7 - position % 8)
    }
  }
  const counter = Math.floor(Date.now() / 30_000)
  return [-1, 0, 1].some(offset => {
    const input = Buffer.alloc(8)
    input.writeBigUInt64BE(BigInt(counter + offset))
    const mac = createHmac('sha1', key).update(input).digest()
    const number = (mac.readUInt32BE(mac[mac.length - 1] & 15) & 0x7fffffff) % 1_000_000
    return equal(String(number).padStart(6, '0'), code)
  })
}

type Writer = Pick<typeof db, 'insert' | 'delete'>
async function replaceSession(writer: Writer, req: Request, userId: string, pending: boolean) {
  const old = req.cookies.session
  if (typeof old === 'string') await writer.delete(sessions).where(eq(sessions.id, digest(old)))
  const token = randomToken()
  const maxAge = pending ? 5 * minute : 30 * day
  await writer.insert(sessions).values({
    id: digest(token), userId, pending, createdAt: new Date().toISOString(), expires: Date.now() + maxAge,
  })
  return { token, maxAge }
}

function sessionCookie(res: Response, session: { token: string; maxAge: number }) {
  res.cookie('session', session.token, { ...cookieOptions, maxAge: session.maxAge })
}

auth.get('/csrf-token', (req, res) => {
  const existing = req.signedCookies.csrf
  const token = typeof existing === 'string' ? existing : randomToken()
  res.cookie('csrf', token, { ...cookieOptions, signed: true })
  res.json({ token })
})

auth.use((req, _res, next) => {
  const token = req.get('x-csrf-token')
  if (req.method === 'POST' && (typeof req.signedCookies.csrf !== 'string' || !token || !equal(req.signedCookies.csrf, token))) {
    return next(new HttpError(403, 'Invalid CSRF token'))
  }
  const path = req.path.toLowerCase().replace(/\/$/, '')
  if (req.method === 'POST' && sensitivePaths.includes(path)) {
    const key = JSON.stringify([req.ip, path])
    const now = Date.now()
    let window = attemptWindows.get(key)
    if (!window || window.expires <= now) {
      window = { count: 0, expires: now + minute }
      attemptWindows.set(key, window)
    }
    window.count++
    if (window.count > 30) return next(new HttpError(429, 'Too many attempts'))
  }
  next()
})

auth.post('/signup', route(async (req, res) => {
  const { email: input, password, displayName, country } = body(req)
  const email = emailAddress(input)
  if (!email || !validPassword(password) || typeof displayName !== 'string' ||
    [...displayName].length < 2 || [...displayName].length > 30 || !displayName.trim() ||
    (country !== 'DE' && country !== 'AT' && country !== 'CH')) fail(400, 'Invalid signup details')
  if (await db.select({ id: users.id }).from(users).where(eq(users.email, email)).get()) fail(409, 'Email already taken')
  const user = { id: randomUUID(), email }
  const encoded = await encodePassword(password)
  const session = await db.transaction(async tx => {
    await tx.insert(users).values({ ...user, password: encoded, displayName, country })
    return replaceSession(tx, req, user.id, false)
  })
  sessionCookie(res, session)
  res.status(201).json({ user })
}))

auth.post('/login', route(async (req, res) => {
  const { email: input, password } = body(req)
  const email = emailAddress(input)
  if (!email || !validPassword(password)) fail(401, 'Invalid credentials')
  const user = await db.select().from(users).where(eq(users.email, email)).get()
  const encoded = await encodePassword(password, user?.password.split(':')[0] ?? '0'.repeat(32))
  if (!user || !equal(encoded, user.password)) fail(401, 'Invalid credentials')
  const session = await db.transaction(tx => replaceSession(tx, req, user.id, Boolean(user.totp)))
  sessionCookie(res, session)
  res.json(user.totp ? { requiresTotp: true } : { user: publicUser(user) })
}))

auth.post('/totp/setup', route(async (req, res) => {
  const { user } = await signedIn(req)
  if (user.totp) fail(400, 'Two-factor authentication is already enabled')
  const setupToken = randomToken()
  const secret = makeSecret()
  await db.insert(tokens).values({ id: digest(setupToken), userId: user.id, kind: 'setup', value: secret, expires: Date.now() + 10 * minute })
  res.json({ secret, setupToken })
}))

auth.post('/totp/enable', route(async (req, res) => {
  const { user } = await signedIn(req)
  const { setupToken, code } = body(req)
  if (typeof setupToken !== 'string' || user.totp) fail(400, 'Invalid setup')
  const setup = await db.select().from(tokens).where(and(
    eq(tokens.id, digest(setupToken)), eq(tokens.userId, user.id), eq(tokens.kind, 'setup'), gt(tokens.expires, Date.now()),
  )).get()
  if (!setup?.value || !validTotp(setup.value, code)) fail(400, 'Invalid setup or code')
  const backupCodes = Array.from({ length: 10 }, () => randomBytes(8).toString('hex'))
  await db.transaction(async tx => {
    await tx.update(users).set({ totp: setup.value }).where(eq(users.id, user.id))
    await tx.delete(tokens).where(and(eq(tokens.userId, user.id), eq(tokens.kind, 'setup')))
    await tx.insert(tokens).values(backupCodes.map(code => ({
      id: digest(code), userId: user.id, kind: 'backup', expires: Number.MAX_SAFE_INTEGER,
    })))
  })
  res.json({ backupCodes })
}))

function finishLogin(backup: boolean) {
  return route(async (req, res) => {
    const pending = await findSession(req, true)
    const { code } = body(req)
    if (!pending?.user.totp || typeof code !== 'string') fail(401, 'Invalid login or code')
    const { user } = pending
    if (!backup && !validTotp(user.totp!, code)) fail(401, 'Invalid login or code')
    const session = await db.transaction(async tx => {
      if (backup) {
        const consumed = await tx.delete(tokens).where(and(
          eq(tokens.id, digest(code)), eq(tokens.userId, user.id), eq(tokens.kind, 'backup'),
        )).returning({ id: tokens.id })
        if (!consumed.length) fail(401, 'Invalid login or code')
      }
      return replaceSession(tx, req, user.id, false)
    })
    sessionCookie(res, session)
    res.json({ user: publicUser(user) })
  })
}

auth.post('/totp/verify', finishLogin(false))
auth.post('/totp/backup', finishLogin(true))

auth.post('/logout', route(async (req, res) => {
  const token = req.cookies.session
  if (typeof token === 'string') await db.delete(sessions).where(eq(sessions.id, digest(token)))
  res.clearCookie('session', cookieOptions).json({})
}))

auth.get('/session', route(async (req, res) => {
  const { user } = await signedIn(req)
  res.json({ user: publicUser(user) })
}))

auth.get('/sessions', route(async (req, res) => {
  const { user } = await signedIn(req)
  const own = await db.select({ id: sessions.id, createdAt: sessions.createdAt }).from(sessions)
    .where(and(eq(sessions.userId, user.id), eq(sessions.pending, false), gt(sessions.expires, Date.now())))
  res.json({ sessions: own })
}))

auth.post('/sessions/revoke', route(async (req, res) => {
  const { user } = await signedIn(req)
  const { sessionId } = body(req)
  if (typeof sessionId !== 'string') fail(400, 'Invalid session ID')
  const revoked = await db.delete(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id))).returning()
  if (!revoked.length) fail(404, 'Session not found')
  res.json({})
}))

auth.post('/password-reset/request', route(async (req, res) => {
  const email = emailAddress(body(req).email)
  const user = email && await db.select().from(users).where(eq(users.email, email)).get()
  if (user) {
    const token = randomToken()
    const origin = process.env.PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 3000}`
    const link = new URL('/reset-password', origin)
    link.searchParams.set('token', token)
    await db.insert(tokens).values({ id: digest(token), userId: user.id, kind: 'reset', expires: Date.now() + 30 * minute })
    sendMail({ to: user.email, subject: 'Reset your Kram password', text: `Reset your password: ${link}` })
  }
  res.json({})
}))

auth.post('/password-reset/confirm', route(async (req, res) => {
  const { token, password } = body(req)
  if (typeof token !== 'string' || !validPassword(password)) fail(400, 'Invalid reset details')
  const reset = await db.select().from(tokens).where(and(
    eq(tokens.id, digest(token)), eq(tokens.kind, 'reset'), gt(tokens.expires, Date.now()),
  )).get()
  if (!reset) fail(400, 'Invalid reset token')
  const encoded = await encodePassword(password)
  await db.transaction(async tx => {
    await tx.update(users).set({ password: encoded }).where(eq(users.id, reset.userId))
    await tx.delete(tokens).where(and(eq(tokens.userId, reset.userId), ne(tokens.kind, 'backup')))
    await tx.delete(sessions).where(eq(sessions.userId, reset.userId))
  })
  res.clearCookie('session', cookieOptions).json({})
}))
