import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import { authRouter, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './chat/router'

const app = express()
app.use(sessionMiddleware)
// both routers parse JSON bodies themselves, chat only after it knows the user
app.use('/chat', chatRouter)
app.use('/auth', authRouter)

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: 'Not found' })
})

app.use((err: Error & { status?: number }, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err)
  const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500
  if (status === 500) console.error(err)
  res.status(status).json({ error: status === 500 ? 'Internal server error' : err.message })
})

app.listen(Number(process.env['PORT'] ?? 3000))
