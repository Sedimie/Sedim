import cookieParser from 'cookie-parser'
import express from 'express'
import { authRouter, publicUser, requireLogin } from './auth'
import { chatRouter } from './chat'

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '16kb' }))
  app.use(cookieParser())

  app.get('/me', requireLogin, (req, res) => {
    res.json(publicUser(req.authUser!))
  })
  app.use('/auth', authRouter)
  app.use('/chat', chatRouter)

  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' })
  })

  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      const status = (err as { status?: number }).status
      if (typeof status === 'number' && status >= 400 && status < 500) {
        res.status(status).json({ error: 'bad request' })
        return
      }
      console.error(err)
      if (!res.headersSent) res.status(500).json({ error: 'internal error' })
    },
  )

  return app
}
