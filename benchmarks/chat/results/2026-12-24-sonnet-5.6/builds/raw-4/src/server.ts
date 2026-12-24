import express from 'express'
import type { NextFunction, Request, Response } from 'express'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter, HttpError } from './chat/router'

const app = express()
app.disable('x-powered-by')
app.use(sessionMiddleware)
// the auth router parses its own bodies
app.use('/auth', authRouter)
// log-in check first: a stranger gets 401 whatever the body is
app.use('/chat', requireAuth, express.json(), chatRouter, () => {
  throw new HttpError(404, 'not found')
})

app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err)
  // body parser errors carry a status too
  const status = (err as { status?: number }).status ?? 500
  if (status >= 500) console.error(err)
  res.status(status).json({ error: status >= 500 ? 'internal error' : (err as Error).message })
})

app.listen(Number(process.env['PORT'] ?? 3000))
