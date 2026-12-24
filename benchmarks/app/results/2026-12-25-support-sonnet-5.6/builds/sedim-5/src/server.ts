import { port } from './env' // first: checks the settings
import express, { type ErrorRequestHandler } from 'express'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'
import { nameOfUser } from './profiles'
import { isTeam } from './team'

const app = express()
app.disable('x-powered-by')
app.use(express.json())

app.use('/auth', authRouter)
app.use('/chat', chatRouter)

app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id, email } = res.locals['authUser']
  res.json({ id, email, name: await nameOfUser(id), isTeam: isTeam(email) })
})

const onError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error)
  const status = typeof error?.status === 'number' && error.status < 500 ? error.status : 500
  if (status === 500) console.error(error)
  res.status(status).json({ error: status === 500 ? 'server-error' : 'bad-request' })
}
app.use(onError)

app.listen(port)
