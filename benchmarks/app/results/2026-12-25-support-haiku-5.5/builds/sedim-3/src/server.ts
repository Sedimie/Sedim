import express from 'express'
import { eq } from 'drizzle-orm'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'
import { db } from './db'
import { profiles } from './db/schema'
import { isTeamEmail } from './team'

for (const name of ['DATABASE_URL', 'AUTH_SECRET', 'TEAM_DOMAIN']) {
  if (!process.env[name]) {
    console.error(`${name} is not set`)
    process.exit(1)
  }
}

const app = express()
app.use(express.json())

app.use('/auth', authRouter)

// The spec: a clientId is up to 64 letters and digits. Sedim also accepts dashes and underscores, so check here.
app.post('/chat/conversations/:id/messages', sessionMiddleware, requireAuth, (req, res, next) => {
  const clientId = req.body?.clientId
  if (typeof clientId === 'string' && !/^[A-Za-z0-9]{1,64}$/.test(clientId)) {
    res.status(400).json({ error: 'client-id-invalid' })
    return
  }
  next()
})
app.use('/chat', chatRouter)

app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const user = res.locals['authUser']
  const [row] = await db.select({ name: profiles.name }).from(profiles).where(eq(profiles.userId, String(user.id)))
  res.json({ id: user.id, email: user.email, name: row?.name ?? '', isTeam: isTeamEmail(user.email) })
})

app.listen(Number(process.env['PORT'] ?? 3000))
