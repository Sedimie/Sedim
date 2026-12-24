import express, { type ErrorRequestHandler } from 'express'
import { nameOf } from './profiles'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'
import { isTeam } from './team'

for (const key of ['DATABASE_URL', 'AUTH_SECRET', 'TEAM_DOMAIN']) {
  if (!process.env[key]) throw new Error(`${key} is not set`)
}
if (!process.env['APP_URL']) {
  console.warn('APP_URL is not set: links in emails will start with http://localhost')
  process.env['APP_URL'] = `http://localhost:${process.env['PORT'] ?? 3000}`
}

const app = express()
app.use(express.json())

// The chat wants a JSON content type on every write, and a DELETE has no body to label.
// Safe against other websites: a browser never sends a cross-site DELETE without a CORS preflight.
app.use('/chat', (req, _res, next) => {
  if (req.method === 'DELETE') req.headers['content-type'] ??= 'application/json'
  next()
})

app.use('/auth', authRouter)
app.use('/chat', chatRouter)

app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id, email } = res.locals['authUser']
  res.json({ id, email, name: await nameOf(id), isTeam: isTeam(email) })
})

const errors: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  const status = error.status >= 400 && error.status < 500 ? error.status : 500
  if (status === 500) console.error(error)
  res.status(status).json({ error: status === 500 ? 'server-error' : 'bad-request' })
}
app.use(errors)

app.listen(Number(process.env['PORT'] ?? 3000))
