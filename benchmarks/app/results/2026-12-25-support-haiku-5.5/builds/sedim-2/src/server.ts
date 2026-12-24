import express from 'express'
import { eq } from 'drizzle-orm'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'
import { db } from './db'
import { profiles } from './db/schema'
import { isTeamEmail, teamDomain } from './team'

// Fails at start-up, not on the first request, when the team domain is missing.
teamDomain()

const app = express()
app.use(express.json())

app.use('/auth', authRouter)
app.use('/chat', chatRouter)

app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id, email } = res.locals['authUser']
  const [profile] = await db.select().from(profiles).where(eq(profiles.userId, String(id)))
  res.json({ id, email, name: profile?.name ?? '', isTeam: isTeamEmail(email) })
})

app.listen(Number(process.env['PORT'] ?? 3000))
