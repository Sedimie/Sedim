import cookieParser from 'cookie-parser'
import express, { type ErrorRequestHandler } from 'express'
import { config } from './config'
import { csrfProtection } from './csrf'
import { HttpError } from './http'
import { auth } from './routes/auth'
import { invitesRouter } from './routes/invites'
import { purgeExpired } from './session'

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', config.trustProxy)
app.use((_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
  next()
})
app.use(cookieParser())
app.use(csrfProtection)
app.use(express.json({ limit: '10kb' }))

app.use('/auth', auth)
app.use('/invites', invitesRouter)
app.use(() => {
  throw new HttpError(404, 'not found')
})

const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  if (err instanceof HttpError) return void res.status(err.status).json({ error: err.message })
  // body-parser errors carry a 4xx status.
  const status: unknown = err?.status
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return void res.status(status).json({ error: 'bad request' })
  }
  // Log the cause only: query errors carry bound values such as password hashes.
  console.error(err?.cause ?? err)
  res.status(500).json({ error: 'internal error' })
}
app.use(onError)

const purge = () => purgeExpired().catch((err: unknown) => console.error('purge failed:', (err as Error).cause ?? err))
setInterval(purge, 60 * 60_000).unref()

app.listen(config.port, (err) => {
  if (err) throw err
  console.log(`listening on ${config.port}`)
  void purge()
})
