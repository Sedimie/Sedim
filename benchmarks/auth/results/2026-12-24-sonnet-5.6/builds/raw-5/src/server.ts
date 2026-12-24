import { and, eq, isNull, lt, ne } from 'drizzle-orm'
import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { config } from './config'
import { sha256 } from './crypto'
import { db } from './db'
import { invites, resetTokens, sessions } from './db/schema'
import { HttpError, requireCsrf } from './http'
import { auth } from './routes/auth'
import { invitesRouter } from './routes/invites'

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', config.trustProxy)
app.use((_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  next()
})
app.use(cookieParser())
app.use(express.json({ limit: '10kb' }))
app.use(requireCsrf)
app.use('/auth', auth)
app.use('/invites', invitesRouter)
app.use(() => {
  throw new HttpError(404, 'Not found')
})

const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message })
  // Body parser errors carry a 4xx status; their messages may echo input.
  const status: unknown = (err as { status?: unknown } | null)?.status
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return void res.status(status).json({ error: 'Bad request' })
  }
  // Log the cause only: query errors list their parameters, which include hashes.
  console.error(err instanceof Error ? ((err.cause as Error | undefined)?.stack ?? err.stack) : err)
  res.status(500).json({ error: 'Internal server error' })
}
app.use(onError)

// Make BOOTSTRAP_INVITE exist, and withdraw an unused one that has since been changed.
const bootstrapHash = sha256(config.bootstrapInvite)
await db.delete(invites).where(
  and(eq(invites.bootstrap, true), isNull(invites.usedBy), ne(invites.codeHash, bootstrapHash)),
)
await db.insert(invites)
  .values({ codeHash: bootstrapHash, bootstrap: true, createdAt: Date.now() })
  .onConflictDoNothing()

setInterval(() => {
  const now = Date.now()
  Promise.all([
    db.delete(sessions).where(lt(sessions.expiresAt, now)),
    db.delete(resetTokens).where(lt(resetTokens.expiresAt, now)),
  ]).catch((err) => console.error('Cleanup failed', err))
}, 60 * 60 * 1000).unref()

app.listen(config.port, (err) => {
  if (err) throw err
  console.log(`Listening on port ${config.port}`)
})
