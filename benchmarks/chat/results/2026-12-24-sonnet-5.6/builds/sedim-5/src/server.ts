import express, { type NextFunction, type Request, type Response } from 'express'
import { authRouter, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(sessionMiddleware)
app.use('/auth', authRouter)
// No body parser before chat: it reads bodies itself, after checking who is asking.
app.use('/chat', chatRouter)

// errors are JSON too, such as a body that cannot be parsed
app.use((err: { status?: number }, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err)
  const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500
  if (status === 500) console.error(err)
  res.status(status).json({ error: status === 500 ? 'server-error' : 'bad-request' })
})

app.listen(Number(process.env['PORT'] ?? 3000))
