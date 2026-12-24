import express from 'express'
import type { ErrorRequestHandler } from 'express'
import cookieParser from 'cookie-parser'
import { env } from './env'
import { authRouter, invitesRouter, csrfGuard, authConfig, ensureBootstrapInvite } from './sedim/auth'

await ensureBootstrapInvite(authConfig, env.bootstrapInvite)

const app = express()
app.disable('x-powered-by')
app.use(express.json())
app.use(cookieParser())
app.use(csrfGuard)
app.use('/auth', authRouter)
app.use('/invites', invitesRouter)

app.use((_req, res) => { res.status(404).json({ error: 'not found' }) })

const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) { next(error); return }
  const status: number = typeof error?.status === 'number' ? error.status : 500
  if (status >= 500) console.error(error)
  res.status(status).json({ error: status >= 500 ? 'internal error' : 'bad request' })
}
app.use(handleError)

app.listen(env.port, error => {
  if (error) throw error
  console.log(`Listening on port ${env.port}`)
})
