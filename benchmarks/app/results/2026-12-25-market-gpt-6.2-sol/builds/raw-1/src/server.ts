import express, { type ErrorRequestHandler } from 'express'
import cookieParser from 'cookie-parser'
import { randomUUID } from 'node:crypto'
import { and, desc, eq } from 'drizzle-orm'
import { auth } from './auth'
import { chat } from './chat'
import { db } from './db/index'
import { listings } from './db/schema'
import { body, fail, HttpError, param, route, signedIn } from './http'

const secret = process.env.AUTH_SECRET
if (!secret) throw new Error('AUTH_SECRET must be set')

const app = express()
app.disable('x-powered-by')
app.use(express.json())
app.use(cookieParser(secret))
app.use('/auth', auth)
app.use('/chat', chat)

const listingFields = {
  id: listings.id, title: listings.title, priceCents: listings.priceCents, sellerId: listings.sellerId, sold: listings.sold,
}

app.post('/listings', route(async (req, res) => {
  const { user } = await signedIn(req)
  const { title, priceCents } = body(req)
  if (typeof title !== 'string' || [...title].length < 3 || [...title].length > 80 ||
    typeof priceCents !== 'number' || !Number.isSafeInteger(priceCents) || priceCents <= 0) fail(400, 'Invalid listing')
  const listing = { id: randomUUID(), title, priceCents, sellerId: user.id, sold: false }
  await db.insert(listings).values(listing)
  res.status(201).json({ listing })
}))

app.get('/listings', route(async (_req, res) => {
  const available = await db.select(listingFields).from(listings).where(eq(listings.sold, false)).orderBy(desc(listings.order))
  res.json({ listings: available })
}))

app.post('/listings/:id/sold', route(async (req, res) => {
  const { user } = await signedIn(req)
  const id = param(req, 'id')
  const [listing] = await db.update(listings).set({ sold: true })
    .where(and(eq(listings.id, id), eq(listings.sellerId, user.id))).returning(listingFields)
  if (!listing) fail(404, 'Listing not found')
  res.json({ listing })
}))

app.get('/me', route(async (req, res) => {
  const { user: { id, displayName, country } } = await signedIn(req)
  const forSale = await db.$count(listings, and(eq(listings.sellerId, id), eq(listings.sold, false)))
  res.json({ id, displayName, country, forSale })
}))

app.use((_req, _res, next) => next(new HttpError(404, 'Not found')))
const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: error.message })
  } else if (typeof error.status === 'number' && error.status >= 400 && error.status < 500) {
    res.status(error.status).json({ error: 'Invalid request' })
  } else {
    console.error(error)
    res.status(500).json({ error: 'Internal server error' })
  }
}
app.use(handleError)
app.listen(Number(process.env.PORT ?? 3000))
