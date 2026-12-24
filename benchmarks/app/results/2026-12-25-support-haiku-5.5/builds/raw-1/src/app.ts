import express, { type NextFunction, type Request, type Response } from 'express'
import cookieParser from 'cookie-parser'
import { authRouter } from './auth/routes'
import { authOf, requireUser } from './auth/session'
import { chatRouter } from './chat/routes'
import { fail } from './http'
import { isTeamEmail } from './team'

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '32kb' }))
  app.use(cookieParser())

  app.use('/auth', authRouter)
  app.use('/chat', chatRouter)

  app.get('/me', requireUser, (_req, res) => {
    const user = authOf(res).user
    res.json({ id: user.id, email: user.email, name: user.name, isTeam: isTeamEmail(user.email) })
  })

  app.use((_req, res) => {
    fail(res, 404, 'Not found')
  })

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const e = err as { type?: string; status?: number }
    if (e.type === 'entity.parse.failed') return fail(res, 400, 'Invalid JSON')
    if (e.type === 'entity.too.large') return fail(res, 413, 'Request body too large')
    console.error(err)
    fail(res, 500, 'Server error')
  })

  return app
}
