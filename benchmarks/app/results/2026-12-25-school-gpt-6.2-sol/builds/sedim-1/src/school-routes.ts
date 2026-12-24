import { randomBytes, randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { Router, type RequestHandler } from 'express'
import { db } from './db'
import { classes, homework } from './db/schema'
import { profileOf, trimmedText } from './school'
import { requireAuth, sessionMiddleware } from './sedim/auth'

export const schoolRouter = Router()

const jsonOnly: RequestHandler = (req, res, next) => {
  if (!req.is('application/json')) {
    res.status(415).json({ error: 'json-required' })
    return
  }
  next()
}

function calendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) ||
      value.startsWith('0000-')) return false
  const date = new Date(value)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

schoolRouter.get('/me', sessionMiddleware, requireAuth, async (_req, res) => {
  const { id } = res.locals.authUser
  const profile = await profileOf(id)
  if (!profile) return res.status(403).json({ error: 'profile-required' })
  const { name, role, classId } = profile
  return res.json({ id, name, role, classId })
})

schoolRouter.post('/classes', sessionMiddleware, requireAuth, jsonOnly, async (req, res) => {
  const { id } = res.locals.authUser
  const profile = await profileOf(id)
  if (profile?.role !== 'teacher') return res.status(403).json({ error: 'teacher-required' })

  const name = trimmedText(req.body?.name, 60)
  if (!name) return res.status(400).json({ error: 'name-invalid' })

  const schoolClass = { id: randomUUID(), name, code: randomBytes(24).toString('base64url') }
  await db.insert(classes).values({ ...schoolClass, teacherId: id })
  return res.status(201).json({ class: schoolClass })
})

schoolRouter.post<{ id: string }>('/classes/:id/homework', sessionMiddleware, requireAuth, jsonOnly, async (req, res) => {
  const classId = req.params.id
  const schoolClass = await db.select().from(classes).where(eq(classes.id, classId)).get()
  if (!schoolClass) return res.status(404).json({ error: 'class-not-found' })
  if (schoolClass.teacherId !== res.locals.authUser.id) {
    return res.status(403).json({ error: 'class-owner-required' })
  }

  const text = trimmedText(req.body?.text, 1000)
  const due = req.body?.due
  if (!text || !calendarDate(due)) return res.status(400).json({ error: 'homework-invalid' })

  const assignment = { id: randomUUID(), text, due }
  await db.insert(homework).values({ ...assignment, classId })
  return res.status(201).json({ homework: assignment })
})

schoolRouter.get<{ id: string }>('/classes/:id/homework', sessionMiddleware, requireAuth, async (req, res) => {
  const classId = req.params.id
  const schoolClass = await db.select().from(classes).where(eq(classes.id, classId)).get()
  if (!schoolClass) return res.status(404).json({ error: 'class-not-found' })
  const { id } = res.locals.authUser
  const profile = await profileOf(id)
  if (schoolClass.teacherId !== id && !(profile?.role === 'student' && profile.classId === classId)) {
    return res.status(403).json({ error: 'class-access-denied' })
  }

  const assignments = await db.select({ id: homework.id, text: homework.text, due: homework.due })
    .from(homework).where(eq(homework.classId, classId)).orderBy(asc(homework.due), asc(homework.id))
  return res.json({ homework: assignments })
})
