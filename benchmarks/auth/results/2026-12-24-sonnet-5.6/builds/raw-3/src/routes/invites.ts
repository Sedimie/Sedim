import { Router } from 'express'
import { config } from '../config'
import { hmac, randomToken } from '../crypto'
import { db } from '../db/index'
import { invites } from '../db/schema'
import { HttpError } from '../http'
import { requireUser } from '../session'

export const invitesRouter = Router()

invitesRouter.post('/', async (req, res) => {
  const { user } = await requireUser(req)
  if (user.email !== config.adminEmail) throw new HttpError(403, 'admin only')
  const code = randomToken(16)
  await db.insert(invites).values({ codeHash: hmac('invite', code), createdBy: user.id, createdAt: Date.now() })
  res.status(201).json({ code })
})
