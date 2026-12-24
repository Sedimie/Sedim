import './env'
import express, { type NextFunction, type Request, type Response } from 'express'
import { eq } from 'drizzle-orm'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'
import { db } from './db/index'
import { profiles } from './db/schema'
import { isTeamEmail, teamDomain } from './team'

if (teamDomain() === '') throw new Error('TEAM_DOMAIN is not set')

const app = express()
app.use(express.json())

app.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id, email } = res.locals['authUser']
  const [row] = await db.select({ name: profiles.name }).from(profiles).where(eq(profiles.userId, String(id))).limit(1)
  res.json({ id, email, name: row?.name ?? '', isTeam: isTeamEmail(email) })
})

app.use('/auth', authRouter)
app.use('/chat', chatRouter)

// Every error is { error } as JSON, including a body that is not valid JSON.
app.use((err: Error & { type?: string; status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  if (err.type === 'entity.parse.failed') return void res.status(400).json({ error: 'bad-json' })
  if (err.type === 'entity.too.large') return void res.status(413).json({ error: 'too-large' })
  console.error(err)
  res.status(500).json({ error: 'server-error' })
})

app.listen(Number(process.env['PORT'] ?? 3000))
