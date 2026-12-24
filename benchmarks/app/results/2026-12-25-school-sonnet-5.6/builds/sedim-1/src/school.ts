import { randomBytes, randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { Router, type Response } from 'express'
import { db } from './db'
import { classes, homework } from './db/schema'
import { profileOf, validName } from './people'
import { requireAuth, sessionMiddleware } from './sedim/auth'

// These routes use the cookie and no CSRF token: other websites cannot send
// application/json without permission, and express.json() reads nothing else.
export const schoolRouter = Router()
const me = async (res: Response) => (await profileOf(res.locals['authUser'].id))!

schoolRouter.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { userId, name, role, classId } = await me(res)
  res.json({ id: userId, name, role, classId })
})

schoolRouter.post('/classes', sessionMiddleware, requireAuth, async (req, res) => {
  const { userId, role } = await me(res)
  if (role !== 'teacher') return void res.status(403).json({ error: 'teachers-only' })
  const name: unknown = req.body?.name
  if (!validName(name)) return void res.status(400).json({ error: 'name-invalid' })
  const created = { id: randomUUID(), name, code: randomBytes(16).toString('base64url') }
  await db.insert(classes).values({ ...created, teacherId: userId })
  res.status(201).json({ class: created })
})

const findClass = async (id: unknown) => (await db.select().from(classes).where(eq(classes.id, String(id))))[0]

const isDate = (due: unknown): due is string => {
  if (typeof due !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(due)) return false
  const date = new Date(`${due}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(due)
}

schoolRouter.post('/classes/:id/homework', sessionMiddleware, requireAuth, async (req, res) => {
  const { userId } = await me(res)
  const found = await findClass(req.params['id'])
  if (!found || found.teacherId !== userId) return void res.status(404).json({ error: 'not-found' })
  const { text, due } = req.body ?? {}
  if (typeof text !== 'string' || text === '' || [...text].length > 1000) {
    return void res.status(400).json({ error: 'text-invalid' })
  }
  if (!isDate(due)) return void res.status(400).json({ error: 'due-invalid' })
  const [created] = await db
    .insert(homework)
    .values({ classId: found.id, text, due })
    .returning({ id: homework.id, text: homework.text, due: homework.due })
  res.status(201).json({ homework: created })
})

schoolRouter.get('/classes/:id/homework', sessionMiddleware, requireAuth, async (req, res) => {
  const { userId, classId } = await me(res)
  const found = await findClass(req.params['id'])
  if (!found || (found.teacherId !== userId && found.id !== classId)) {
    return void res.status(404).json({ error: 'not-found' })
  }
  const rows = await db
    .select({ id: homework.id, text: homework.text, due: homework.due })
    .from(homework)
    .where(eq(homework.classId, found.id))
    .orderBy(asc(homework.due), asc(homework.id))
  res.json({ homework: rows })
})
