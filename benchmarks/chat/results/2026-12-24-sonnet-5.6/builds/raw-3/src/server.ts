import express, { type ErrorRequestHandler } from 'express'
import { authRouter, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './chat/router'
import { client } from './db/index'

// readers such as backups do not block writes, and a locked database is waited for
await client.execute('PRAGMA journal_mode = WAL')
await client.execute('PRAGMA busy_timeout = 5000')

const app = express()
app.use(sessionMiddleware)
app.use('/auth', authRouter) // parses its own bodies
app.use('/chat', chatRouter)

const onError: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err)
  // our HttpError and the body parser's errors carry a status
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 500
  if (status === 500) console.error(err)
  res.status(status).json({ error: status === 500 ? 'Internal server error' : String(err.message) })
}
app.use(onError)

app.listen(Number(process.env['PORT'] ?? 3000))
