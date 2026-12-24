import { and, eq, lt } from 'drizzle-orm'
import { type Request, type Response, Router } from 'express'
import { randomBytes } from 'node:crypto'
import { decrypt, encrypt, hashBackupCode } from '../crypto'
import { db } from '../db/index'
import { backupCodes, sessions, users } from '../db/schema'
import { field, HttpError } from '../http'
import { attempt } from '../rate-limit'
import { requirePending, requireSession, startSession } from '../session'
import { base32Encode, matchTotp, newTotpSecret } from '../totp'

export const totp = Router()

type User = typeof users.$inferSelect

const normalizeBackupCode = (code: string) => code.replace(/[\s-]/g, '').toUpperCase()

totp.post('/setup', async (req, res) => {
  const { user } = await requireSession(req)
  const secret = newTotpSecret()
  const codes = Array.from({ length: 10 }, () => base32Encode(randomBytes(10)))
  await db.batch([
    db.update(users).set({ totpSecret: encrypt(secret), totpLastStep: 0 }).where(eq(users.id, user.id)),
    db.delete(backupCodes).where(eq(backupCodes.userId, user.id)),
    db.insert(backupCodes).values(codes.map((c) => ({ userId: user.id, codeHash: hashBackupCode(user.id, c) }))),
    db.delete(sessions).where(and(eq(sessions.userId, user.id), eq(sessions.pendingTotp, true))),
  ])
  res.json({ secret, backupCodes: codes })
})

/** Shared second step of login. `consume` must use up the code atomically. */
async function completeLogin(req: Request, res: Response, consume: (user: User, code: string) => Promise<boolean>) {
  const { user, session } = await requirePending(req)
  const code = field(req, 'code', 64)
  const refund = attempt(`totp:${user.id}`, 10)
  if (!(await consume(user, code))) throw new HttpError(401, 'invalid code')
  refund()
  const claimed = await db.delete(sessions).where(eq(sessions.id, session.id)).returning({ id: sessions.id })
  if (claimed.length === 0) throw new HttpError(401, 'not authenticated')
  await startSession(req, res, user)
  res.json({ user: { id: user.id, email: user.email } })
}

totp.post('/verify', (req, res) =>
  completeLogin(req, res, async (user, code) => {
    if (!user.totpSecret) return false
    const step = matchTotp(decrypt(user.totpSecret), code.replace(/\s/g, ''))
    if (step === null) return false
    // Succeeds only for a step newer than the last one used.
    const updated = await db
      .update(users)
      .set({ totpLastStep: step })
      .where(and(eq(users.id, user.id), lt(users.totpLastStep, step)))
      .returning({ id: users.id })
    return updated.length === 1
  }),
)

totp.post('/backup', (req, res) =>
  completeLogin(req, res, async (user, code) => {
    const deleted = await db
      .delete(backupCodes)
      .where(eq(backupCodes.codeHash, hashBackupCode(user.id, normalizeBackupCode(code))))
      .returning({ userId: backupCodes.userId })
    return deleted.length === 1
  }),
)
