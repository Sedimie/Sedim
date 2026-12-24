import { randomUUID } from 'node:crypto'
import { and, count, desc, eq, sql } from 'drizzle-orm'
import { Router } from 'express'
import { db } from './db/index'
import { listings, profiles } from './db/schema'
import { requireAuth, sessionMiddleware } from './sedim/auth'
import { textBetween } from './text'

// These routes need no CSRF token: the session cookie is SameSite=Lax, so other websites cannot use it to POST.
const publicFields = {
  id: listings.id,
  title: listings.title,
  priceCents: listings.priceCents,
  sellerId: listings.sellerId,
  sold: listings.sold,
}

export const marketRouter = Router()

marketRouter.get('/me', sessionMiddleware, requireAuth,async (_req, res) => {
  const userId: string = res.locals['authUser'].id
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, userId))
  if (!profile) throw new Error(`User ${userId} has no profile`)
  const [open] = await db.select({ forSale: count() }).from(listings).where(and(eq(listings.sellerId, userId), eq(listings.sold, false)))
  res.json({ id: userId, displayName: profile.displayName, country: profile.country, forSale: open!.forSale })
})

marketRouter.get('/listings', async (_req, res) => {
  // shortcut: everything in one answer, as the app expects. Needs paging once there are thousands.
  const found = await db.select(publicFields).from(listings).where(eq(listings.sold, false)).orderBy(desc(listings.createdAt), desc(sql`rowid`))
  res.json({ listings: found })
})

marketRouter.post('/listings', sessionMiddleware, requireAuth,async (req, res) => {
  const title = textBetween(req.body?.title, 3, 80)
  const priceCents: unknown = req.body?.priceCents
  if (!title) return void res.status(400).json({ error: 'title-invalid' })
  if (typeof priceCents !== 'number' || !Number.isSafeInteger(priceCents) || priceCents <= 0) {
    return void res.status(400).json({ error: 'price-invalid' })
  }
  const listing = { id: randomUUID(), title, priceCents, sellerId: res.locals['authUser'].id as string, sold: false }
  await db.insert(listings).values({ ...listing, createdAt: new Date() })
  res.status(201).json({ listing })
})

marketRouter.post('/listings/:id/sold', sessionMiddleware, requireAuth,async (req, res) => {
  const id = String(req.params['id'])
  const [listing] = await db.select(publicFields).from(listings).where(eq(listings.id, id))
  if (!listing) return void res.status(404).json({ error: 'not-found' })
  if (listing.sellerId !== res.locals['authUser'].id) return void res.status(403).json({ error: 'not-allowed' })
  await db.update(listings).set({ sold: true }).where(eq(listings.id, id))
  res.json({ listing: { ...listing, sold: true } })
})
