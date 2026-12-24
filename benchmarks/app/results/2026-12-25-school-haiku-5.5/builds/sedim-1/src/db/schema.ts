import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

// One row per account. `userId` is the id of the Sedim user.
export const profiles = sqliteTable('profiles', {
  userId: text('user_id').primaryKey(),
  email: text('email').notNull().unique(), // lower case, as Sedim stores it
  name: text('name').notNull(),
  role: text('role', { enum: ['teacher', 'student'] }).notNull(),
  classId: integer('class_id'),
})

export const classes = sqliteTable('classes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  // Signup code of the class. Made by the server, never guessable.
  code: text('code').notNull().unique(),
  teacherId: text('teacher_id').notNull(),
})

export const homework = sqliteTable('homework', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  classId: integer('class_id').notNull().references(() => classes.id),
  text: text('text').notNull(),
  due: text('due').notNull(), // YYYY-MM-DD
})
