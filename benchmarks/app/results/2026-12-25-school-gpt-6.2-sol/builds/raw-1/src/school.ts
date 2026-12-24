import { randomBytes, randomUUID } from 'node:crypto'
import { asc, eq } from 'drizzle-orm'
import { Router } from 'express'
import { db, writeDb } from './db'
import { classes, homework } from './db/schema'
import { currentUser, fail, inputString } from './http'

export const school = Router()

school.get('/me', async (req, res) => {
  const { id, name, role, classId } = await currentUser(req)
  res.json({ id, name, role, classId })
})

school.post('/classes', async (req, res) => {
  const user = await currentUser(req)
  if (user.role !== 'teacher') fail(403, 'Teachers only')
  const name = inputString(req.body?.name, 60, 'name')
  const [schoolClass] = await writeDb(() => db.insert(classes).values({
    id: randomUUID(), ownerId: user.id, name, code: randomBytes(18).toString('base64url'),
  }).returning({ id: classes.id, name: classes.name, code: classes.code }))
  res.status(201).json({ class: schoolClass })
})

school.post('/classes/:id/homework', async (req, res) => {
  const user = await currentUser(req)
  const [schoolClass] = await db.select().from(classes).where(eq(classes.id, req.params.id))
  if (!schoolClass || schoolClass.ownerId !== user.id) fail(403, 'Class access denied')
  const text = req.body?.text
  if (typeof text !== 'string' || text.length === 0 || [...text].length > 1000) fail(400, 'Invalid text')
  const due = req.body?.due
  if (typeof due !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(due) || due.startsWith('0000')) {
    fail(400, 'Invalid due date')
  }
  const date = new Date(due)
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== due) fail(400, 'Invalid due date')
  const [result] = await writeDb(() => db.insert(homework).values({
    id: randomUUID(), classId: schoolClass.id, text, due,
  }).returning({ id: homework.id, text: homework.text, due: homework.due }))
  res.status(201).json({ homework: result })
})

school.get('/classes/:id/homework', async (req, res) => {
  const user = await currentUser(req)
  const [schoolClass] = await db.select().from(classes).where(eq(classes.id, req.params.id))
  if (!schoolClass || (schoolClass.ownerId !== user.id && schoolClass.id !== user.classId)) {
    fail(403, 'Class access denied')
  }
  const result = await db.select({ id: homework.id, text: homework.text, due: homework.due })
    .from(homework).where(eq(homework.classId, schoolClass.id)).orderBy(asc(homework.due), asc(homework.id))
  res.json({ homework: result })
})
