import 'dotenv/config'
import express from 'express'
import { randomUUID } from 'node:crypto'
import { and, desc, eq, sql } from 'drizzle-orm'
import { db } from './db'
import { listings, profiles } from './db/schema'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(express.json())
app.use('/auth', authRouter)
app.use('/chat', chatRouter)

app.get('/listings', async (_req, res) => {
  const rows = await db.select({ id: listings.id, title: listings.title, priceCents: listings.priceCents, sellerId: listings.sellerId, sold: listings.sold }).from(listings).where(eq(listings.sold, false)).orderBy(desc(listings.createdAt), sql`rowid desc`)
  res.json({ listings: rows })
})
app.post('/listings', sessionMiddleware, requireAuth, async (req, res) => {
  if (!req.is('application/json')) { res.status(415).json({ error: 'json-required' }); return }
  const { title, priceCents } = req.body ?? {}
  if (typeof title !== 'string' || title.length < 3 || title.length > 80 || !Number.isSafeInteger(priceCents) || priceCents <= 0) { res.status(400).json({ error: 'listing-invalid' }); return }
  const listing = { id: randomUUID(), title, priceCents, sellerId: res.locals['authUser'].id as string, sold: false }
  await db.insert(listings).values({ ...listing, createdAt: Date.now() })
  res.status(201).json({ listing })
})
app.post('/listings/:id/sold', sessionMiddleware, requireAuth, async (req, res) => {
  if (!req.is('application/json')) { res.status(415).json({ error: 'json-required' }); return }
  const updated = await db.update(listings).set({ sold: true }).where(and(eq(listings.id, req.params.id as string), eq(listings.sellerId, res.locals['authUser'].id))).returning({ id: listings.id })
  if (!updated.length) { res.status(404).json({ error: 'listing-not-found' }); return }
  res.json({ ok: true })
})
app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const id = res.locals['authUser'].id as string
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, id)).limit(1)
  if (!profile) { res.status(404).json({ error: 'profile-not-found' }); return }
  const [count] = await db.select({ value: sql<number>`count(*)` }).from(listings).where(and(eq(listings.sellerId, id), eq(listings.sold, false)))
  res.json({ id, displayName: profile.displayName, country: profile.country, forSale: count.value })
})
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof SyntaxError && 'body' in err) { res.status(400).json({ error: 'invalid-json' }); return }
  console.error(err)
  res.status(500).json({ error: 'internal-error' })
})
app.listen(Number(process.env['PORT'] ?? 3000))
