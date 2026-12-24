import type { NextFunction, Request, Response } from 'express'
import { Router } from 'express'
import { and, count, desc, eq } from 'drizzle-orm'
import { db } from '../db/index'
import { listings, profiles } from '../db/schema'
import { requireAuth, sessionMiddleware } from '../sedim/auth'
import { checkListing } from './validate'

export const kramRouter = Router()

type ListingRow = typeof listings.$inferSelect

const toListing = (row: ListingRow) => ({
  id: row.id,
  title: row.title,
  priceCents: row.priceCents,
  sellerId: row.sellerId,
  sold: row.sold,
})

/** Refuses writes that another website sent with the visitor's cookie. */
function sameSiteOnly(req: Request, res: Response, next: NextFunction) {
  if (req.get('sec-fetch-site') === 'cross-site') {
    res.status(403).json({ error: 'cross-site-request' })
    return
  }
  next()
}

function userIdOf(res: Response): string {
  return (res.locals['authUser'] as { id: string }).id
}

kramRouter.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const userId = userIdOf(res)
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, userId)).limit(1)
  const [{ forSale }] = await db
    .select({ forSale: count() })
    .from(listings)
    .where(and(eq(listings.sellerId, userId), eq(listings.sold, false)))
  res.json({
    id: userId,
    displayName: profile?.displayName ?? null,
    country: profile?.country ?? null,
    forSale,
  })
})

kramRouter.get('/listings', async (_req, res) => {
  const rows = await db
    .select()
    .from(listings)
    .where(eq(listings.sold, false))
    .orderBy(desc(listings.createdAt), desc(listings.id))
  res.json({ listings: rows.map(toListing) })
})

kramRouter.post('/listings', sessionMiddleware, requireAuth, sameSiteOnly, async (req, res) => {
  if (!req.is('application/json')) {
    res.status(400).json({ error: 'json-required' })
    return
  }
  const checked = checkListing(req.body)
  if (!checked.ok) {
    res.status(400).json({ error: checked.error })
    return
  }
  const [row] = await db
    .insert(listings)
    .values({ ...checked.value, sellerId: userIdOf(res), sold: false, createdAt: new Date() })
    .returning()
  res.status(201).json({ listing: toListing(row!) })
})

kramRouter.post('/listings/:id/sold', sessionMiddleware, requireAuth, sameSiteOnly, async (req, res) => {
  const id = Number(req.params['id'])
  if (!Number.isSafeInteger(id) || id <= 0) {
    res.status(404).json({ error: 'not-found' })
    return
  }
  const [row] = await db.select().from(listings).where(eq(listings.id, id)).limit(1)
  if (!row) {
    res.status(404).json({ error: 'not-found' })
    return
  }
  if (row.sellerId !== userIdOf(res)) {
    res.status(403).json({ error: 'not-seller' })
    return
  }
  const [updated] = await db
    .update(listings)
    .set({ sold: true })
    .where(eq(listings.id, id))
    .returning()
  res.status(200).json({ listing: toListing(updated!) })
})
