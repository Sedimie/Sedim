import { Router } from 'express'
import { and, count, eq } from 'drizzle-orm'
import { db } from '../db'
import { listings, users } from '../db/schema'
import { requireUser, userIdOf } from '../auth/session'
import { HttpError } from '../lib/http'

export const meRouter = Router()

meRouter.get('/', requireUser, async (_req, res) => {
  const me = userIdOf(res)
  const user = await db
    .select({ id: users.id, displayName: users.displayName, country: users.country })
    .from(users)
    .where(eq(users.id, me))
    .get()
  if (!user) throw new HttpError(401, 'not signed in')
  const [{ forSale }] = await db
    .select({ forSale: count() })
    .from(listings)
    .where(and(eq(listings.sellerId, me), eq(listings.sold, false)))
  res.json({ id: user.id, displayName: user.displayName, country: user.country, forSale })
})
