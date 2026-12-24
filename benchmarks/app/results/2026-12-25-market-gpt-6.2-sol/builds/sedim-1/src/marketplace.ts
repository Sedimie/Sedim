import { and, count, desc, eq } from 'drizzle-orm'
import { Router } from 'express'
import { db } from './db'
import { listings, profiles } from './db/schema'
import { requireAuth, sessionMiddleware } from './sedim/auth'

export const marketplace = Router()

marketplace.get('/listings', async (_req, res) => {
  const forSale = await db.select().from(listings)
    .where(eq(listings.sold, false)).orderBy(desc(listings.id))
  res.json({ listings: forSale })
})

marketplace.post('/listings', sessionMiddleware, requireAuth, async (req, res) => {
  const { title, priceCents } = req.body ?? {}
  if (!req.is('application/json') || typeof title !== 'string'
    || [...title].length < 3 || [...title].length > 80
    || !Number.isSafeInteger(priceCents) || priceCents <= 0) {
    res.status(400).json({ error: 'invalid-listing' })
    return
  }

  const [listing] = await db.insert(listings)
    .values({ title, priceCents, sellerId: res.locals.authUser.id }).returning()
  res.status(201).json({ listing })
})

marketplace.post('/listings/:id/sold', sessionMiddleware, requireAuth, async (req, res) => {
  const origin = req.get('origin')
  if (!req.is('application/json') && origin && origin !== process.env.APP_URL
    && origin !== `${req.protocol}://${req.get('host')}`) {
    res.status(403).json({ error: 'invalid-origin' })
    return
  }

  const rawId = req.params.id
  const id = Number(rawId)
  if (typeof rawId !== 'string' || !/^\d+$/.test(rawId) || !Number.isSafeInteger(id)) {
    res.status(400).json({ error: 'invalid-request' })
    return
  }

  const [listing] = await db.update(listings).set({ sold: true })
    .where(and(eq(listings.id, id), eq(listings.sellerId, res.locals.authUser.id))).returning()
  if (!listing) {
    res.status(404).json({ error: 'listing-not-found' })
    return
  }
  res.json({ ok: true })
})

marketplace.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id } = res.locals.authUser
  const [profile] = await db.select({ displayName: profiles.displayName, country: profiles.country })
    .from(profiles).where(eq(profiles.userId, id))
  const [{ forSale }] = await db.select({ forSale: count() }).from(listings)
    .where(and(eq(listings.sellerId, id), eq(listings.sold, false)))
  res.json({ id, ...profile, forSale })
})
