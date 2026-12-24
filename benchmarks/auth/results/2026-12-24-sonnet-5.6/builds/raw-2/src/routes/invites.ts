import { Router } from 'express'
import { config } from '../config'
import { randomToken, sha256 } from '../crypto'
import { db } from '../db/index'
import { invites } from '../db/schema'
import { HttpError } from '../http'
import { requireAuth } from '../session'

export const inviteRoutes = Router()

inviteRoutes.post('/', async (req, res) => {
  const { user } = await requireAuth(req)
  if (user.email !== config.adminEmail) throw new HttpError(403, 'Only the admin can create invites')
  const code = randomToken(18)
  await db.insert(invites).values({ codeHash: sha256(code), createdAt: Date.now() })
  res.status(201).json({ code })
})
