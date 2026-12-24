import { Router } from 'express'
import { desc, eq } from 'drizzle-orm'
import { db } from '../db'
import { listings } from '../db/schema'
import { requireUser, userIdOf } from '../auth/session'
import { HttpError, bodyOf, idOrNotFound, nowIso } from '../lib/http'
import * as rules from '../lib/rules'

export const listingsRouter = Router()

type ListingRow = typeof listings.$inferSelect

function listingView(row: ListingRow) {
  return { id: row.id, title: row.title, priceCents: row.priceCents, sellerId: row.sellerId, sold: row.sold }
}

/** Unsold listings, newest first. No sign-in needed. */
listingsRouter.get('/', async (_req, res) => {
  const rows = await db
    .select()
    .from(listings)
    .where(eq(listings.sold, false))
    .orderBy(desc(listings.createdAt), desc(listings.id))
  res.json({ listings: rows.map(listingView) })
})

listingsRouter.post('/', requireUser, async (req, res) => {
  const body = bodyOf(req)
  const title = rules.listingTitle(body['title'])
  const price = rules.priceCents(body['priceCents'])
  const [row] = await db
    .insert(listings)
    .values({ title, priceCents: price, sellerId: userIdOf(res), sold: false, createdAt: nowIso() })
    .returning()
  res.status(201).json({ listing: listingView(row!) })
})

listingsRouter.post('/:id/sold', requireUser, async (req, res) => {
  const id = idOrNotFound(req.params['id'], 'listing')
  const [row] = await db.select().from(listings).where(eq(listings.id, id)).limit(1)
  if (!row) throw new HttpError(404, 'listing not found')
  if (row.sellerId !== userIdOf(res)) throw new HttpError(403, 'only the seller can mark this as sold')
  const [updated] = await db.update(listings).set({ sold: true }).where(eq(listings.id, id)).returning()
  res.json({ listing: listingView(updated!) })
})
