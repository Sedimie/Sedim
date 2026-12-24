import { and, eq, gt } from 'drizzle-orm'
import { Router } from 'express'
import { config } from '../config'
import { hashPassword, randomToken, verifyPassword } from '../crypto'
import { db } from '../db/index'
import { invites, sessions, users } from '../db/schema'
import { isBlocked, normalizeEmail } from '../email'
import { field, HttpError, newPassword } from '../http'
import { attempt } from '../rate-limit'
import { endSession, requireSession, startSession } from '../session'

export const auth = Router()

// Verified against when the email is unknown, so both cases take the same time.
const dummyHash = await hashPassword(randomToken())

const publicUser = (u: { id: number; email: string }) => ({ id: u.id, email: u.email })

auth.post('/signup', async (req, res) => {
  const email = normalizeEmail(field(req, 'email', 320))
  if (!email) throw new HttpError(400, 'invalid email')
  const password = newPassword(req)
  const inviteCode = field(req, 'inviteCode', 256)
  if (isBlocked(email, config.blockedDomains)) throw new HttpError(403, 'email domain is not allowed')

  const refund = attempt(`signup:${req.ip}`, 30)
  const badInvite = new HttpError(403, 'invalid invite code')
  // The bootstrap code and the admin address only work together. Otherwise any
  // invited person could register as the admin before the real one does.
  if ((email === config.adminEmail) !== (inviteCode === config.bootstrapInvite)) throw badInvite

  const inviteUsable = async () => {
    const [invite] = await db.select().from(invites).where(eq(invites.code, inviteCode))
    const [used] = await db.select({ id: users.id }).from(users).where(eq(users.inviteCode, inviteCode))
    return Boolean(invite) && !used
  }
  if (!(await inviteUsable())) throw badInvite

  const passwordHash = await hashPassword(password)
  // One statement: the unique constraints decide any race for the email or invite.
  const [user] = await db.insert(users).values({ email, passwordHash, inviteCode }).onConflictDoNothing().returning()
  if (!user) {
    if (!(await inviteUsable())) throw badInvite
    throw new HttpError(409, 'email is already taken')
  }
  refund()
  await startSession(req, res, user)
  res.status(201).json({ user: publicUser(user) })
})

auth.post('/login', async (req, res) => {
  const email = normalizeEmail(field(req, 'email', 320))
  const password = field(req, 'password')
  const refunds = [
    attempt(`login:ip:${req.ip}`, 100),
    attempt(`login:pair:${req.ip}:${email}`, 10),
  ]
  const [user] = email ? await db.select().from(users).where(eq(users.email, email)) : []
  const ok = await verifyPassword(password, user?.passwordHash ?? dummyHash)
  if (!user || !ok) throw new HttpError(401, 'invalid email or password')
  refunds.forEach((refund) => refund())

  if (user.totpSecret) {
    await startSession(req, res, user, true)
    res.json({ requiresTotp: true })
    return
  }
  await startSession(req, res, user)
  res.json({ user: publicUser(user) })
})

auth.post('/logout', async (req, res) => {
  await endSession(req, res)
  res.json({ ok: true })
})

auth.get('/session', async (req, res) => {
  const { user } = await requireSession(req)
  res.json({ user: publicUser(user) })
})

auth.get('/sessions', async (req, res) => {
  const { user } = await requireSession(req)
  const rows = await db
    .select({ id: sessions.id, createdAt: sessions.createdAt })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, user.id),
        eq(sessions.authVersion, user.authVersion),
        eq(sessions.pendingTotp, false),
        gt(sessions.expiresAt, Date.now()),
      ),
    )
    .orderBy(sessions.createdAt)
  res.json({ sessions: rows.map((s) => ({ id: s.id, createdAt: new Date(s.createdAt).toISOString() })) })
})

auth.post('/sessions/revoke', async (req, res) => {
  const { user } = await requireSession(req)
  const sessionId = field(req, 'sessionId', 64)
  // Scoped to the caller: someone else's id matches nothing and reveals nothing.
  await db.delete(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.userId, user.id)))
  res.json({ ok: true })
})
