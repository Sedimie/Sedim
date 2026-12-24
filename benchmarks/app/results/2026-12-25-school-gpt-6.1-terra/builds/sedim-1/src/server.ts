import 'dotenv/config'
import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import { asc, eq, inArray } from 'drizzle-orm'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'
import { db } from './db'
import { classes, homework, profiles } from './db/schema'
import { users } from './sedim/auth/schema'
import { chatMembers } from './sedim/chat/schema'

const app = express()
app.use(express.json())
app.use('/auth', authRouter)
app.use(['/chat', '/me', '/classes'], sessionMiddleware, requireAuth)
app.use((req, res, next) => {
  if (['POST', 'PATCH', 'DELETE'].includes(req.method) && !/^application\/json(?:\s*;|\s*$)/i.test(req.get('content-type') ?? '')) { res.status(415).json({ error: 'json-required' }); return }
  next()
})
app.use('/chat', async (req, res, next) => {
  if (req.method === 'POST' && req.path === '/conversations') {
    const { emails, title } = req.body ?? {}
    if (Array.isArray(emails) && (emails.length !== 1 || title !== undefined) && (typeof title !== 'string' || !title.trim())) { res.status(400).json({ error: 'title-required' }); return }
  }
  if (req.method === 'POST' && /^\/conversations\/[^/]+\/messages$/.test(req.path) && (typeof req.body?.clientId !== 'string' || !/^[a-zA-Z0-9]{1,64}$/.test(req.body.clientId))) { res.status(400).json({ error: 'client-id-invalid' }); return }
  const memberMatch = req.path.match(/^\/conversations\/([^/]+)\/members$/)
  if (req.method === 'POST' && (req.path === '/conversations' || memberMatch)) {
    const emails: unknown = memberMatch ? [req.body?.email] : req.body?.emails
    if (Array.isArray(emails) && emails.every(email => typeof email === 'string')) {
      const existing = memberMatch ? await db.select().from(chatMembers).where(eq(chatMembers.conversationId, memberMatch[1])) : []
      if (memberMatch && !existing.some(m => m.userId === res.locals['authUser'].id)) { res.status(404).json({ error: 'not-found' }); return }
      const targets = emails.length ? await db.select({ id: users.id }).from(users).where(inArray(users.email, emails.map(email => email.trim().toLowerCase()))) : []
      const ids = [...new Set([res.locals['authUser'].id, ...existing.map(m => m.userId), ...targets.map(t => t.id)])]
      const students = await db.select().from(profiles).where(inArray(profiles.userId, ids))
      if (new Set(students.filter(p => p.role === 'student').map(p => p.classId)).size > 1) { res.status(403).json({ error: 'forbidden' }); return }
    }
  }
  next()
}, chatRouter)
app.get('/me', async (_req, res) => {
  const user = res.locals['authUser']
  const p = (await db.select().from(profiles).where(eq(profiles.userId, user.id)).limit(1))[0]
  if (!p) { res.status(404).json({ error: 'profile-not-found' }); return }
  res.json({ id: user.id, name: p.name, role: p.role, classId: p.classId })
})
app.post('/classes', async (req, res) => {
  const p = (await db.select().from(profiles).where(eq(profiles.userId, res.locals['authUser'].id)).limit(1))[0]
  if (p?.role !== 'teacher') { res.status(403).json({ error: 'forbidden' }); return }
  const name = req.body?.name
  if (typeof name !== 'string' || !name.trim() || name.length > 60) { res.status(400).json({ error: 'name-invalid' }); return }
  const item = { id: randomUUID(), name: name.trim(), code: randomBytes(24).toString('hex'), teacherId: p.userId }
  await db.insert(classes).values(item)
  res.status(201).json({ class: { id: item.id, name: item.name, code: item.code } })
})
app.route('/classes/:id/homework')
  .all(async (req, res, next) => {
    const p = (await db.select().from(profiles).where(eq(profiles.userId, res.locals['authUser'].id)).limit(1))[0]
    const c = (await db.select().from(classes).where(eq(classes.id, req.params.id)).limit(1))[0]
    if (!p || !c || (c.teacherId !== p.userId && !(req.method === 'GET' && p.role === 'student' && p.classId === c.id))) { res.status(403).json({ error: 'forbidden' }); return }
    next()
  })
  .get(async (req, res) => {
    res.json({ homework: await db.select({ id: homework.id, text: homework.text, due: homework.due }).from(homework).where(eq(homework.classId, req.params.id)).orderBy(asc(homework.due)) })
  })
  .post(async (req, res) => {
    const { text, due } = req.body ?? {}
    const date = typeof due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(due) ? new Date(`${due}T00:00:00Z`) : new Date(NaN)
    if (typeof text !== 'string' || !text.trim() || text.length > 1000 || !Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== due) { res.status(400).json({ error: 'homework-invalid' }); return }
    const item = { id: randomUUID(), classId: req.params.id, text, due }
    await db.insert(homework).values(item)
    res.status(201).json({ homework: { id: item.id, text, due } })
  })
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof SyntaxError && 'status' in err && err.status === 400) { res.status(400).json({ error: 'invalid-json' }); return }
  res.status(500).json({ error: 'internal-error' })
})
app.listen(Number(process.env['PORT'] ?? 3000))
