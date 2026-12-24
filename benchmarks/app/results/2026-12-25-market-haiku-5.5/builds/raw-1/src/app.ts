import type { NextFunction, Request, Response } from 'express'
import express from 'express'
import cookieParser from 'cookie-parser'
import { authRouter } from './routes/auth'
import { chatRouter } from './routes/chat'
import { listingsRouter } from './routes/listings'
import { meRouter } from './routes/me'
import { HttpError } from './lib/http'

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '64kb' }))
  app.use(cookieParser())

  app.use('/auth', authRouter)
  app.use('/me', meRouter)
  app.use('/listings', listingsRouter)
  app.use('/chat', chatRouter)

  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' })
  })

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message })
      return
    }
    const status = (err as { status?: unknown })?.status
    if (typeof status === 'number' && status >= 400 && status < 500) {
      // Body-parser errors such as malformed JSON.
      res.status(status).json({ error: 'bad request' })
      return
    }
    console.error(err)
    res.status(500).json({ error: 'internal error' })
  })

  return app
}
