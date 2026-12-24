import express, { type NextFunction, type Request, type Response } from 'express'
import cookieParser from 'cookie-parser'
import { authRouter } from './auth/routes'
import { requireUser } from './auth/session'
import { chatRouter } from './chat/routes'
import { HttpError } from './rules'

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json())
  app.use(cookieParser())

  app.use('/auth', authRouter)
  app.use('/chat', chatRouter)

  // Rule 6: 200 { id, email, name, isTeam } or 401.
  app.get('/me', requireUser, (req, res) => {
    res.json(req.user)
  })

  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' })
  })

  // Every error is JSON `{ error }`.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message })
      return
    }
    const status = (err as { status?: unknown })?.status
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: 'bad request' })
      return
    }
    console.error(err)
    res.status(500).json({ error: 'server error' })
  })

  return app
}
