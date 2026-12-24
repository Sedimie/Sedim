import express, { type ErrorRequestHandler } from 'express'
import { marketplace } from './marketplace'
import { authRouter } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(express.json())

app.use('/auth', (req, res, next) => {
  const json = res.json.bind(res)
  res.json = (body) => {
    if (res.statusCode >= 400) return json(body)
    if (body?.user) return json({ user: { id: body.user.id, email: body.user.email } })
    if (req.path === '/totp/setup' && body?.setupToken) {
      return json({ secret: body.secret, setupToken: body.setupToken })
    }
    if (req.path === '/sessions' && Array.isArray(body?.sessions)) {
      return json({ sessions: body.sessions.map(({ id, createdAt }: { id: string; createdAt: unknown }) => ({ id, createdAt })) })
    }
    return json(body)
  }
  next()
}, authRouter)
app.use('/chat', chatRouter)
app.use(marketplace)
app.use((_req, res) => {
  res.status(404).json({ error: 'not-found' })
})

const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error)
    return
  }
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500
    ? error.status : 500
  if (status === 500) console.error(error)
  res.status(status).json({ error: status === 500 ? 'internal-error' : 'invalid-request' })
}
app.use(handleError)
app.listen(Number(process.env['PORT'] ?? 3000))
