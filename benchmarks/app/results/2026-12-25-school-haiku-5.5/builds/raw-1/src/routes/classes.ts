import { Router } from 'express'
import { asc, eq } from 'drizzle-orm'
import { db } from '../db/index.js'
import { classes, homework } from '../db/schema.js'
import { randomToken } from '../lib/crypto.js'
import { notFound, forbidden } from '../lib/http.js'
import { parseDate, parseHomeworkText, parseId, parseName } from '../lib/validate.js'
import { currentTeacher, currentUser } from '../middleware/session.js'

export const classesRouter = Router()

/** Teachers create a class. The join code is random and only the teacher gets it here. */
classesRouter.post('/', async (req, res) => {
  const teacher = currentTeacher(req)
  const name = parseName(req.body?.name)
  const [cls] = await db
    .insert(classes)
    .values({ name, code: randomToken(12), teacherId: teacher.id })
    .returning()
  res.status(201).json({ class: { id: cls!.id, name: cls!.name, code: cls!.code } })
})

async function findClass(idParam: string | undefined) {
  const id = parseId(idParam)
  if (id === null) throw notFound('Class not found')
  const [cls] = await db.select().from(classes).where(eq(classes.id, id)).limit(1)
  if (!cls) throw notFound('Class not found')
  return cls
}

/** Only the teacher who made the class. */
classesRouter.post('/:id/homework', async (req, res) => {
  const me = currentUser(req)
  const cls = await findClass(req.params['id'])
  if (me.role !== 'teacher' || cls.teacherId !== me.id) {
    throw forbidden('Only the teacher of this class can set homework')
  }
  const text = parseHomeworkText(req.body?.text)
  const due = parseDate(req.body?.due)
  const [hw] = await db
    .insert(homework)
    .values({ classId: cls.id, text, due })
    .returning()
  res.status(201).json({ homework: { id: hw!.id, text: hw!.text, due: hw!.due } })
})

/** Students of the class and the teacher who made it. Earliest due date first. */
classesRouter.get('/:id/homework', async (req, res) => {
  const me = currentUser(req)
  const cls = await findClass(req.params['id'])
  const isTeacher = me.role === 'teacher' && cls.teacherId === me.id
  const isStudent = me.role === 'student' && me.classId === cls.id
  if (!isTeacher && !isStudent) throw forbidden('Not a member of this class')

  const rows = await db
    .select({ id: homework.id, text: homework.text, due: homework.due })
    .from(homework)
    .where(eq(homework.classId, cls.id))
    .orderBy(asc(homework.due), asc(homework.id))
  res.json({ homework: rows })
})
