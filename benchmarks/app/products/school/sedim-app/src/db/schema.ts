import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const profiles = sqliteTable('profiles', { userId: text('user_id').primaryKey(), name: text('name').notNull(), classId: text('class_id') })
export const classes = sqliteTable('classes', { id: text('id').primaryKey(), name: text('name').notNull(), code: text('code').notNull().unique(), teacherId: text('teacher_id').notNull() })
export const homework = sqliteTable('homework', { id: text('id').primaryKey(), classId: text('class_id').notNull(), text: text('text').notNull(), due: text('due').notNull() })
