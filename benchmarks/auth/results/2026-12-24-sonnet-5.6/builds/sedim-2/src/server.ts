import express, { type Request, type Response, type NextFunction } from 'express'
import cookieParser from 'cookie-parser'
import { authRouter, invitesRouter, csrfProtection, seedBootstrapInvite } from './sedim/auth/index'
import { HttpError } from './sedim/auth/operations'

await seedBootstrapInvite()

const app = express()
app.disable('x-powered-by')
// behind a reverse proxy, set TRUST_PROXY to the number of proxies so rate limits see client IPs
const trustProxy = Number(process.env['TRUST_PROXY'] ?? 0)
if (trustProxy) app.set('trust proxy', trustProxy)

app.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store')
  next()
})
app.use(express.json())
app.use(cookieParser())
app.use(csrfProtection)
app.use('/auth', authRouter)
app.use('/invites', invitesRouter)

app.use((_req, res) => {
  res.status(404).json({ error: 'not found' })
})

app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err)
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message })
    return
  }
  // body-parser errors carry a client status
  const status = (err as { status?: unknown }).status
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: 'invalid request body' })
    return
  }
  // a database error's message includes the query parameters, so log only its cause
  console.error(err instanceof Error ? (err.cause ?? err.stack) : err)
  res.status(500).json({ error: 'internal error' })
})

app.listen(Number(process.env['PORT'] ?? 3000))
