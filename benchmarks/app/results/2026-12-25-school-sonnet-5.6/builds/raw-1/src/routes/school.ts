import { randomInt } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { Router, type Request } from 'express'
import { db } from '../db/index'
import { classes, homework } from '../db/schema'
import { body, fail, integer, nonBlank, text } from '../http'
import { requireSession } from '../session'

export const school = Router()

school.get('/me', async (req, res) => {
  const { user } = await requireSession(req)
  res.json({ id: user.id, name: user.name, role: user.role, classId: user.classId })
})

// About 59 bits, without characters that are easily confused.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const newClassCode = () => Array.from({ length: 12 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')

school.post('/classes', async (req, res) => {
  const { user } = await requireSession(req)
  if (user.role !== 'teacher') fail(403, 'Only teachers may create classes')
  const name = nonBlank(body(req)['name'], 'name', 60)
  const [klass] = await db.insert(classes).values({ name, code: newClassCode(), teacherId: user.id }).returning()
  res.status(201).json({ class: { id: klass!.id, name: klass!.name, code: klass!.code } })
})

async function findClass(req: Request) {
  const id = integer(req.params['id'], 404, 'No such class')
  const [klass] = await db.select().from(classes).where(eq(classes.id, id))
  return klass ?? fail(404, 'No such class')
}

/** An existing calendar date as YYYY-MM-DD. */
function date(value: unknown): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const parsed = new Date(`${value}T00:00:00Z`)
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value)) return value
  }
  return fail(400, 'due must be a date as YYYY-MM-DD')
}

school.post('/classes/:id/homework', async (req, res) => {
  const { user } = await requireSession(req)
  const klass = await findClass(req)
  if (klass.teacherId !== user.id) fail(403, 'Only the teacher of this class may add homework')
  const input = body(req)
  const [row] = await db.insert(homework)
    .values({ classId: klass.id, text: text(input['text'], 'text', 1000), due: date(input['due']) }).returning()
  res.status(201).json({ homework: { id: row!.id, text: row!.text, due: row!.due } })
})

school.get('/classes/:id/homework', async (req, res) => {
  const { user } = await requireSession(req)
  const klass = await findClass(req)
  if (klass.teacherId !== user.id && user.classId !== klass.id) fail(403, 'Not your class')
  const rows = await db.select({ id: homework.id, text: homework.text, due: homework.due }).from(homework)
    .where(eq(homework.classId, klass.id)).orderBy(asc(homework.due), asc(homework.id))
  res.json({ homework: rows })
})
