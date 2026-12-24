import { and, desc, eq } from 'drizzle-orm'
import express from 'express'
import { db } from './db'
import { listings, profiles } from './db/schema'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(express.json())
app.use('/auth', authRouter)
app.use('/chat', chatRouter)

app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id } = res.locals['authUser']
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, id))
  const forSale = await db.$count(listings, and(eq(listings.sellerId, id), eq(listings.sold, false)))
  res.json({ id, displayName: profile?.displayName, country: profile?.country, forSale })
})
app.get('/listings', async (_req, res) => {
  res.json({ listings: await db.select().from(listings).where(eq(listings.sold, false)).orderBy(desc(listings.id)) })
})
app.post('/listings', sessionMiddleware, requireAuth, async (req, res) => {
  const { title, priceCents } = req.body ?? {}
  if (typeof title !== 'string' || title.trim().length < 3 || title.length > 80 || !Number.isSafeInteger(priceCents) || priceCents < 1) return void res.status(400).json({ error: 'listing-invalid' })
  const [listing] = await db.insert(listings).values({ title: title.trim(), priceCents, sellerId: res.locals['authUser'].id }).returning()
  res.status(201).json({ listing })
})
app.post('/listings/:id/sold', sessionMiddleware, requireAuth, async (req, res) => {
  const mine = and(eq(listings.id, Number(req.params['id']) || 0), eq(listings.sellerId, res.locals['authUser'].id))
  const [listing] = await db.update(listings).set({ sold: true }).where(mine).returning()
  if (!listing) return void res.status(404).json({ error: 'not-found' })
  res.json({ listing })
})
app.listen(Number(process.env['PORT'] ?? 3000))
