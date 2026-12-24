import './env'
import express, { type ErrorRequestHandler } from 'express'
import { nameOfUser } from './profiles'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'
import { isTeam } from './team'

const app = express()
app.disable('x-powered-by')
app.use(express.json())

app.use('/auth', authRouter)
app.use('/chat', chatRouter)

app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id, email } = res.locals['authUser'] as { id: string; email: string }
  res.json({ id, email, name: (await nameOfUser(id)) ?? '', isTeam: isTeam(email) })
})

app.use((_req, res) => {
  res.status(404).json({ error: 'not-found' })
})

const onError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  const status: number = error.status ?? 500
  if (status >= 500) console.error(error)
  res.status(status).json({ error: status >= 500 ? 'server-error' : 'bad-request' })
}
app.use(onError)

const port = Number(process.env['PORT'] ?? 3000)
app.listen(port, (error) => {
  if (error) throw error
  console.log(`listening on ${port}`)
})
