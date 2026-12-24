import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const classes = sqliteTable('classes', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  code: text('code').notNull().unique(),
  teacherId: text('teacher_id').notNull(),
})

export const profiles = sqliteTable('profiles', {
  userId: text('user_id').primaryKey(),
  name: text('name').notNull(),
  role: text('role', { enum: ['teacher', 'student'] }).notNull(),
  classId: text('class_id'),
})

export const homework = sqliteTable(
  'homework',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    classId: text('class_id').notNull(),
    text: text('text').notNull(),
    due: text('due').notNull(), // YYYY-MM-DD
  },
  (t) => [index('homework_class_due').on(t.classId, t.due)],
)
