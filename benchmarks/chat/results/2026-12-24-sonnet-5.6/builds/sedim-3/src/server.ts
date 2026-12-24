import express, { type ErrorRequestHandler } from 'express'
import { authRouter, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(sessionMiddleware)
// before the body parser: chat reads bodies itself, after it knows who is asking
app.use('/chat', chatRouter)
app.use(express.json())
app.use('/auth', authRouter)

// errors are JSON too, such as a body that cannot be parsed
const errors: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500
  if (status === 500) console.error(err)
  res.status(status).json({ error: status === 500 ? 'server-error' : 'bad-request' })
}
app.use(errors)

app.listen(Number(process.env['PORT'] ?? 3000))
