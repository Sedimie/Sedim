import express from 'express'
import { eq } from 'drizzle-orm'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'
import { db } from './db'
import { profiles } from './db/schema'
import { isTeam } from './team'

const app = express()
app.use(express.json())

app.use('/auth', authRouter)
app.use('/chat', chatRouter)

app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id, email } = res.locals['authUser']
  const [row] = await db.select().from(profiles).where(eq(profiles.userId, String(id)))
  res.json({ id, email, name: row?.name ?? null, isTeam: isTeam(email) })
})

app.listen(Number(process.env['PORT'] ?? 3000))
