import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { config } from './config'
import { issueCsrfToken, requireCsrf } from './csrf'
import { db } from './db/index'
import { invites as invitesTable } from './db/schema'
import { HttpError } from './http'
import { auth } from './routes/auth'
import { invites } from './routes/invites'
import { passwordReset } from './routes/password-reset'
import { totp } from './routes/totp'
import { purgeExpired } from './session'

// Fails here, loudly, if the tables are missing (run `npm run db:push`).
await db.insert(invitesTable).values({ code: config.bootstrapInvite, createdAt: Date.now() }).onConflictDoNothing()
await purgeExpired()
setInterval(() => purgeExpired().catch((err) => console.error(err)), 60 * 60 * 1000).unref()

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', config.trustProxy)

app.use((_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  next()
})
app.use(express.json({ limit: '10kb' }))
app.use(cookieParser())

app.get('/auth/csrf-token', issueCsrfToken)
app.use(requireCsrf)
app.use('/auth', auth)
app.use('/auth/totp', totp)
app.use('/auth/password-reset', passwordReset)
app.use('/invites', invites)

app.use(() => {
  throw new HttpError(404, 'not found')
})

const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  // Errors from the body parser carry a 4xx status.
  const status: unknown = (err as { status?: unknown }).status
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: 'bad request' })
    return
  }
  // Log the message only: full database errors include query parameters.
  const cause = (err as { cause?: unknown }).cause ?? err
  console.error('request failed:', cause instanceof Error ? cause.stack : cause)
  res.status(500).json({ error: 'internal error' })
}
app.use(onError)

app.listen(config.port, (err?: Error) => {
  if (err) throw err
  console.log(`listening on ${config.port}`)
})
