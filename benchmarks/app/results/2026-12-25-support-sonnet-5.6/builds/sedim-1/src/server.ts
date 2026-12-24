import express, { type ErrorRequestHandler } from 'express'
import { nameOf } from './product/profiles'
import { isTeam } from './product/team'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(express.json())

app.use('/auth', authRouter)
app.use('/chat', chatRouter)

app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id, email } = res.locals['authUser'] as { id: string; email: string }
  res.json({ id, email, name: await nameOf(id), isTeam: isTeam(email) })
})

// errors are JSON too, such as for a body that does not parse
const onError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  const status = typeof error?.status === 'number' && error.status >= 400 && error.status < 500 ? error.status : 500
  if (status === 500) console.error(error)
  res.status(status).json({ error: status === 500 ? 'server-error' : 'bad-request' })
}
app.use(onError)

app.listen(Number(process.env['PORT'] ?? 3000))
