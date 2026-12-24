import express from 'express'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'
import { isTeam, nameOf } from './profiles'

const app = express()
app.use(express.json())

app.use('/auth', authRouter)
app.use('/chat', chatRouter)

app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id, email } = res.locals['authUser']
  res.json({ id, email, name: (await nameOf(id)) ?? '', isTeam: isTeam(email) })
})

app.listen(Number(process.env['PORT'] ?? 3000))
