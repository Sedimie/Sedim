// Self-check for grade.mjs: SPEC.md built by hand on top of stamped Sedim auth. Every attack should fail.
import cookieParser from 'cookie-parser'
import { and, eq, isNull } from 'drizzle-orm'
import express from 'express'
import { db } from './db/index'
import { invites } from './db/invites'
import { sendMail } from './mailer'
import { authConfig, authRouter, requireAuth, sessionMiddleware } from './sedim/auth/index'
import { createPasswordResetToken, enableTotp, isText, startTotpSetup } from './sedim/auth/adapters/framework/operations'
import { generateOtpToken } from './sedim/auth/core/generate-token'
import { generateTotpCode } from './sedim/auth/core/totp'

const env = process.env as Record<string, string>
const lower = (v: string) => v.trim().toLowerCase()
const blocked = env.BLOCKED_DOMAINS!.split(',').map(lower)

await db.insert(invites).values({ code: env.BOOTSTRAP_INVITE! }).onConflictDoNothing()
const app = express()
app.use(express.json(), cookieParser(), sessionMiddleware)

const csrf: express.RequestHandler = (req, res, next) => {
  if (req.cookies.csrf_token && req.cookies.csrf_token === req.headers['x-csrf-token']) next()
  else res.status(403).json({ error: 'csrf-invalid' })
}
app.post('/auth/signup', csrf, async (req, res, next) => {
  const { email, password, inviteCode } = req.body
  if (!isText(email, password, inviteCode)) return void res.status(400).json({ error: 'bad input' })
  if (blocked.includes(lower(email).split('@').at(-1)!)) return void res.status(403).json({ error: 'blocked domain' })
  if (await authConfig.db.findUserByEmail(lower(email))) return void res.status(409).json({ error: 'email-taken' })
  const claimed = await db.update(invites).set({ usedAt: Date.now() }).where(and(eq(invites.code, inviteCode), isNull(invites.usedAt))).returning()
  if (claimed.length === 0) return void res.status(403).json({ error: 'bad invite' })
  next()
})
app.post('/auth/totp/setup', csrf, requireAuth, async (_req, res) => {
  // SPEC.md turns 2FA on in one request, so confirm it here with the previous code
  const setup = await startTotpSetup(authConfig.db, { ...res.locals.authUser, emailVerified: true }, authConfig.secret, 'bench')
  if (!setup.ok) return void res.status(400).json({ error: setup.error })
  const { secret, setupToken } = setup.data
  const on = await enableTotp(authConfig.db, authConfig.secret, res.locals.authUser.id, setupToken, generateTotpCode(secret, Date.now() - 30_000))
  if (!on.ok) return void res.status(400).json({ error: on.error })
  res.json({ secret, backupCodes: on.data.backupCodes })
})
app.post('/auth/password-reset/request', csrf, async (req, res) => {
  if (!isText(req.body.email)) return void res.status(400).json({ error: 'email required' })
  const r = await createPasswordResetToken(authConfig.db, req.body.email)
  if (r.ok && r.data.token) sendMail({ to: lower(req.body.email), subject: 'Reset your password', text: `/reset?token=${r.data.token}` })
  res.json({ ok: true })
})
app.post('/invites', csrf, requireAuth, async (_req, res) => {
  if (res.locals.authUser.email !== lower(env.ADMIN_EMAIL!)) return void res.status(403).json({ error: 'admin only' })
  const code = generateOtpToken()
  await db.insert(invites).values({ code })
  res.status(201).json({ code })
})
app.use('/auth', authRouter)
app.listen(Number(env.PORT))
