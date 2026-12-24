import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { config } from './config'
import { isCsrfToken, safeEqual, sha256 } from './crypto'
import { db } from './db/index'
import { invites } from './db/schema'
import { HttpError } from './http'
import { auth } from './routes/auth'
import { invitesRouter } from './routes/invites'
import { CSRF_COOKIE, purgeExpired } from './sessions'

if (config.bootstrapInvite) {
  // Ignored if it already exists, so a used invite stays used across restarts.
  await db
    .insert(invites)
    .values({ codeHash: sha256(config.bootstrapInvite), createdAt: Date.now() })
    .onConflictDoNothing()
}
await purgeExpired()
setInterval(() => void purgeExpired().catch((err) => console.error(err)), 60 * 60_000).unref()

const app = express()
app.disable('x-powered-by')
if (config.trustProxy) app.set('trust proxy', config.trustProxy)

app.use((_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  next()
})
app.use(cookieParser())

// CSRF: every state-changing request needs a signed token in both cookie and header.
app.use((req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  const cookie: unknown = req.cookies?.[CSRF_COOKIE]
  const header = req.get('x-csrf-token')
  if (typeof cookie !== 'string' || !header || !safeEqual(cookie, header) || !isCsrfToken(header)) {
    throw new HttpError(403, 'Invalid CSRF token')
  }
  next()
})
app.use(express.json({ limit: '10kb' }))

app.use('/auth', auth)
app.use('/invites', invitesRouter)

app.use(() => {
  throw new HttpError(404, 'Not found')
})

const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message })
  // Errors from the body parser carry a 4xx status.
  const status = Number((err as { status?: unknown }).status)
  if (status >= 400 && status < 500) return void res.status(status).json({ error: 'Bad request' })
  console.error(err)
  res.status(500).json({ error: 'Internal error' })
}
app.use(onError)

app.listen(config.port, (err) => {
  if (err) throw err
  console.log(`Listening on ${config.port}`)
})
