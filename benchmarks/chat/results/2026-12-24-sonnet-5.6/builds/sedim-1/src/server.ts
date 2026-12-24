import express, { type ErrorRequestHandler } from 'express'
import { authRouter, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
// No body parser here: auth parses its own, and chat reads a body only after checking who sent it.
app.use(sessionMiddleware)
app.use('/auth', authRouter)
app.use('/chat', chatRouter)

// errors from before a route, such as a body that is not JSON, in the same shape as all others
const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500
  if (status === 500) console.error(err)
  res.status(status).json({ error: status === 500 ? 'server-error' : 'bad-request' })
}
app.use(onError)

app.listen(Number(process.env['PORT'] ?? 3000))
