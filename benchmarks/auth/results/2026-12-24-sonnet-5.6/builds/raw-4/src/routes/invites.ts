import { Router } from 'express'
import { config } from '../config'
import { randomToken, sha256 } from '../crypto'
import { db } from '../db/index'
import { invites } from '../db/schema'
import { HttpError } from '../http'
import { requireSession } from '../sessions'

export const invitesRouter = Router()

invitesRouter.post('/', async (req, res) => {
  const { user } = await requireSession(req)
  if (user.email !== config.adminEmail) throw new HttpError(403, 'Admin only')
  const code = randomToken(18)
  await db.insert(invites).values({ codeHash: sha256(code), createdAt: Date.now() })
  res.status(201).json({ code })
})
