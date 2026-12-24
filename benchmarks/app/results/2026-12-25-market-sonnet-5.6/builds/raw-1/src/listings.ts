import { randomUUID } from 'node:crypto'
import { and, count, desc, eq } from 'drizzle-orm'
import { Router } from 'express'
import { db } from './db/index'
import { listings } from './db/schema'
import { body, fail, length, str, tick } from './lib'
import { requireSession } from './session'

export const market = Router()

const publicListing = ({ id, title, priceCents, sellerId, sold }: typeof listings.$inferSelect) =>
  ({ id, title, priceCents, sellerId, sold })

market.post('/listings', async (req, res) => {
  const { user } = await requireSession(req)
  const input = body(req)
  const title = str(input['title'], 'title').trim()
  if (length(title) < 3 || length(title) > 80) fail(400, 'title needs 3 to 80 characters')
  const priceCents = input['priceCents']
  if (typeof priceCents !== 'number' || !Number.isSafeInteger(priceCents) || priceCents <= 0) {
    return fail(400, 'priceCents must be a whole number above 0')
  }
  const listing = { id: randomUUID(), sellerId: user.id, title, priceCents, sold: false, createdAt: tick() }
  await db.insert(listings).values(listing)
  res.status(201).json({ listing: publicListing(listing) })
})

market.get('/listings', async (_req, res) => {
  const rows = await db.select().from(listings).where(eq(listings.sold, false)).orderBy(desc(listings.createdAt))
  res.json({ listings: rows.map(publicListing) })
})

market.post('/listings/:id/sold', async (req, res) => {
  const { user } = await requireSession(req)
  const [listing] = await db.select().from(listings).where(eq(listings.id, req.params.id))
  if (!listing) return fail(404, 'No such listing')
  if (listing.sellerId !== user.id) fail(403, 'Only the seller can do that')
  await db.update(listings).set({ sold: true }).where(eq(listings.id, listing.id))
  res.json({ listing: publicListing({ ...listing, sold: true }) })
})

market.get('/me', async (req, res) => {
  const { user } = await requireSession(req)
  const [row] = await db.select({ forSale: count() }).from(listings)
    .where(and(eq(listings.sellerId, user.id), eq(listings.sold, false)))
  res.json({ id: user.id, displayName: user.displayName, country: user.country, forSale: row!.forSale })
})
