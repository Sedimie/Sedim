import { Router } from 'express'
import { config } from '../config'
import { randomToken } from '../crypto'
import { db } from '../db/index'
import { invites as table } from '../db/schema'
import { HttpError } from '../http'
import { requireSession } from '../session'

export const invites = Router()

invites.post('/', async (req, res) => {
  const { user } = await requireSession(req)
  if (user.email !== config.adminEmail) throw new HttpError(403, 'admin only')
  const code = randomToken(18)
  await db.insert(table).values({ code, createdAt: Date.now() })
  res.status(201).json({ code })
})
