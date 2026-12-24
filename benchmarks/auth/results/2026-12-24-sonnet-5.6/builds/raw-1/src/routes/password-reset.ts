import { and, eq, gt, sql } from 'drizzle-orm'
import { Router } from 'express'
import { config } from '../config'
import { hashPassword, randomToken, sha256 } from '../crypto'
import { db } from '../db/index'
import { passwordResets, sessions, users } from '../db/schema'
import { normalizeEmail } from '../email'
import { field, HttpError, newPassword } from '../http'
import { sendMail } from '../mailer'
import { attempt } from '../rate-limit'

export const passwordReset = Router()

const TOKEN_MS = 60 * 60 * 1000

passwordReset.post('/request', async (req, res) => {
  const email = normalizeEmail(field(req, 'email', 320))
  if (!email) throw new HttpError(400, 'invalid email')
  attempt(`reset:ip:${req.ip}`, 30)
  // Counted whether or not the account exists, so a 429 reveals nothing.
  attempt(`reset:email:${email}`, 5)

  const [user] = await db.select().from(users).where(eq(users.email, email))
  if (user) {
    const token = randomToken()
    await db
      .insert(passwordResets)
      .values({ tokenHash: sha256(token), userId: user.id, expiresAt: Date.now() + TOKEN_MS })
    sendMail({
      to: user.email,
      subject: 'Reset your password',
      // In the URL fragment, so the token stays out of server logs and Referer headers.
      text: `Reset your password (the link works once, for one hour):\n${config.appUrl}/reset-password#token=${token}\n`,
    })
  }
  res.json({ ok: true })
})

passwordReset.post('/confirm', async (req, res) => {
  const tokenHash = sha256(field(req, 'token', 256))
  const password = newPassword(req)
  const badToken = new HttpError(400, 'invalid or expired token')
  const live = and(eq(passwordResets.tokenHash, tokenHash), gt(passwordResets.expiresAt, Date.now()))

  const [reset] = await db.select().from(passwordResets).where(live)
  if (!reset) throw badToken
  const passwordHash = await hashPassword(password)

  // Atomic: of two concurrent confirmations only one gets the row.
  const [claimed] = await db.delete(passwordResets).where(live).returning()
  if (!claimed) throw badToken
  await db.batch([
    db
      .update(users)
      .set({ passwordHash, authVersion: sql`${users.authVersion} + 1` })
      .where(eq(users.id, claimed.userId)),
    db.delete(sessions).where(eq(sessions.userId, claimed.userId)),
    db.delete(passwordResets).where(eq(passwordResets.userId, claimed.userId)),
  ])
  res.json({ ok: true })
})
