import express from 'express'
import { isTeam, nameOf } from './profiles'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(express.json())

app.use('/auth', authRouter)
app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id, email } = res.locals['authUser']
  res.json({ id, email, name: (await nameOf(id)) ?? email.split('@')[0], isTeam: isTeam(email) })
})

app.post('/chat/conversations', sessionMiddleware, requireAuth, (req, res, next) => {
  const { emails, title } = req.body ?? {}
  if (Array.isArray(emails) && emails.length !== 1 &&
      (typeof title !== 'string' || !title.trim())) {
    res.status(400).json({ error: 'title-required' })
    return
  }
  next()
})

app.post('/chat/conversations/:id/messages', sessionMiddleware, requireAuth, (req, res, next) => {
  const { clientId } = req.body ?? {}
  if (typeof clientId !== 'string' || !/^[a-zA-Z0-9]{1,64}$/.test(clientId)) {
    res.status(400).json({ error: 'client-id-invalid' })
    return
  }
  next()
})

app.use('/chat', chatRouter)
app.listen(Number(process.env['PORT'] ?? 3000))
