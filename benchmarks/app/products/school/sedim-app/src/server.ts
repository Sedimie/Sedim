import { randomBytes, randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import express, { type RequestHandler } from 'express'
import { db } from './db'
import { classes, homework } from './db/schema'
import { profileOf, textIn } from './school'
import { authRouter, requireAuth, sessionMiddleware } from './sedim/auth'
import { chatRouter } from './sedim/chat'

const app = express()
app.use(express.json())
app.use('/auth', authRouter)
app.use('/chat', chatRouter)
app.use(sessionMiddleware)

const me: RequestHandler = async (_req, res, next) => {
  res.locals['me'] = await profileOf(res.locals['authUser'].id)
  next()
}
app.get('/me', requireAuth, me, (_req, res) => {
  const { userId, name, classId } = res.locals['me']
  res.json({ id: userId, name, role: classId === null ? 'teacher' : 'student', classId })
})
app.post('/classes', requireAuth, me, async (req, res) => {
  if (res.locals['me'].classId !== null) return void res.status(403).json({ error: 'teachers-only' })
  const name = textIn(req.body?.name, 60)
  if (!name) return void res.status(400).json({ error: 'name-invalid' })
  const made = { id: randomUUID(), name, code: randomBytes(9).toString('base64url') }
  await db.insert(classes).values({ ...made, teacherId: res.locals['me'].userId })
  res.status(201).json({ class: made })
})
const found = async (id: unknown) => (await db.select().from(classes).where(eq(classes.id, String(id))))[0]
app.post('/classes/:id/homework', requireAuth, async (req, res) => {
  const room = await found(req.params['id'])
  if (room?.teacherId !== res.locals['authUser'].id) return void res.status(404).json({ error: 'not-found' })
  const text = textIn(req.body?.text, 1000), due = req.body?.due
  const isDate = typeof due === 'string' && /^\d{4}-\d\d-\d\d$/.test(due) && !Number.isNaN(Date.parse(due)) && new Date(due).toISOString().startsWith(due)
  if (!text || !isDate) return void res.status(400).json({ error: 'homework-invalid' })
  const made = { id: randomUUID(), text, due }
  await db.insert(homework).values({ ...made, classId: room!.id })
  res.status(201).json({ homework: made })
})
app.get('/classes/:id/homework', requireAuth, me, async (req, res) => {
  const room = await found(req.params['id']), { userId, classId } = res.locals['me']
  if (!room || (room.teacherId !== userId && classId !== room.id)) return void res.status(404).json({ error: 'not-found' })
  const { id, text, due } = homework
  res.json({ homework: await db.select({ id, text, due }).from(homework).where(eq(homework.classId, room.id)).orderBy(asc(due)) })
})
app.listen(Number(process.env['PORT'] ?? 3000))
