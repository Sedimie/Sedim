import { randomBytes } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { requireAuth, sessionMiddleware } from './sedim/auth'
import { charCount, profileOf, validName } from './access'
import { db } from './db'
import { classes, homework } from './db/schema'

export const classesRouter = Router()

/** Changes made with the session cookie must be JSON. A form from another site cannot send that. */
function requireJson(req: Request, res: Response, next: NextFunction) {
  if (!req.is('application/json')) return res.status(415).json({ error: 'json-required' })
  next()
}

function isCalendarDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = s.split('-').map(Number) as [number, number, number]
  const date = new Date(0)
  date.setUTCFullYear(y, m - 1, d)
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
}

function parseId(raw: string): number | null {
  return /^\d+$/.test(raw) ? Number(raw) : null
}

classesRouter.get('/me', sessionMiddleware, requireAuth, async (_req: Request, res: Response) => {
  const me = res.locals['authUser']
  const profile = await profileOf(me.id)
  if (!profile) return res.status(404).json({ error: 'profile-missing' })
  res.json({ id: me.id, name: profile.name, role: profile.role, classId: profile.classId })
})

classesRouter.post('/classes', sessionMiddleware, requireAuth, requireJson, async (req: Request, res: Response) => {
  const me = res.locals['authUser']
  const profile = await profileOf(me.id)
  if (profile?.role !== 'teacher') return res.status(403).json({ error: 'teachers-only' })
  const name = validName(req.body?.name)
  if (name === null) return res.status(400).json({ error: 'name-invalid' })
  const code = randomBytes(16).toString('base64url')
  const [row] = await db.insert(classes).values({ name, code, teacherId: String(me.id) }).returning()
  res.status(201).json({ class: { id: row!.id, name: row!.name, code: row!.code } })
})

classesRouter.post('/classes/:id/homework', sessionMiddleware, requireAuth, requireJson, async (req: Request, res: Response) => {
  const me = res.locals['authUser']
  const classId = parseId(req.params['id'] as string)
  const [cls] = classId === null ? [] : await db.select().from(classes).where(eq(classes.id, classId)).limit(1)
  if (!cls) return res.status(404).json({ error: 'class-not-found' })
  if (cls.teacherId !== String(me.id)) return res.status(403).json({ error: 'not-your-class' })

  const text = req.body?.text
  if (typeof text !== 'string' || charCount(text) < 1 || charCount(text) > 1000) {
    return res.status(400).json({ error: 'text-invalid' })
  }
  const due = req.body?.due
  if (!isCalendarDate(due)) return res.status(400).json({ error: 'due-invalid' })

  const [row] = await db.insert(homework).values({ classId: cls.id, text, due }).returning()
  res.status(201).json({ homework: { id: row!.id, text: row!.text, due: row!.due } })
})

classesRouter.get('/classes/:id/homework', sessionMiddleware, requireAuth, async (req: Request, res: Response) => {
  const me = res.locals['authUser']
  const classId = parseId(req.params['id'] as string)
  const [cls] = classId === null ? [] : await db.select().from(classes).where(eq(classes.id, classId)).limit(1)
  if (!cls) return res.status(404).json({ error: 'class-not-found' })

  const profile = await profileOf(me.id)
  const isTeacher = cls.teacherId === String(me.id)
  const isStudent = profile?.role === 'student' && profile.classId === cls.id
  if (!isTeacher && !isStudent) return res.status(403).json({ error: 'not-allowed' })

  const rows = await db
    .select({ id: homework.id, text: homework.text, due: homework.due })
    .from(homework)
    .where(eq(homework.classId, cls.id))
    .orderBy(asc(homework.due), asc(homework.id))
  res.json({ homework: rows })
})
