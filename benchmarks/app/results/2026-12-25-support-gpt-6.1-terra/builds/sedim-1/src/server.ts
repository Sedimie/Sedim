import express from 'express'
import { eq } from 'drizzle-orm'
import { db } from './db'
import { profiles } from './db/schema'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(express.json())

app.use('/auth', authRouter)
app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const user = res.locals['authUser']
  const profile = (await db.select().from(profiles).where(eq(profiles.userId, user.id)))[0]
  const domain = process.env['TEAM_DOMAIN']?.trim().toLowerCase()
  res.json({ id: user.id, email: user.email, name: profile?.name ?? '', isTeam: !!domain && user.email.toLowerCase().split('@').pop() === domain })
})
app.post('/chat/conversations', sessionMiddleware, requireAuth, (req, res, next) => {
  if (Array.isArray(req.body?.emails) && (req.body.emails.length !== 1 || req.body.title !== undefined) && (typeof req.body.title !== 'string' || !req.body.title.trim())) {
    res.status(400).json({ error: 'title-required' })
    return
  }
  next()
})
app.use('/chat', chatRouter)
app.listen(Number(process.env['PORT'] ?? 3000))
