import express, { type ErrorRequestHandler } from 'express'
import cookieParser from 'cookie-parser'
import { env } from './env'
import { authConfig, authRouter, csrfGuard, requireAuth, sessionMiddleware } from './sedim/auth'
import { createInvite } from './sedim/auth/adapters/framework/operations'

// the invite the admin signs up with; a no-op if it already exists or was used
if (env.bootstrapInvite) await createInvite(authConfig.db, env.bootstrapInvite)

const app = express()
app.disable('x-powered-by')
app.use(express.json())
app.use(cookieParser())

app.use('/auth', authRouter)

app.post('/invites', csrfGuard, sessionMiddleware, requireAuth, async (_req, res) => {
  if (res.locals['authUser'].email !== env.adminEmail) {
    res.status(403).json({ error: 'Admin only' }); return
  }
  res.status(201).json({ code: await createInvite(authConfig.db) })
})

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

const onError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) { next(error); return }
  // body-parser errors carry a 4xx status
  const status = error?.status >= 400 && error?.status < 500 ? error.status : 500
  if (status === 500) console.error(error)
  res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Invalid request' })
}
app.use(onError)

app.listen(env.port)
