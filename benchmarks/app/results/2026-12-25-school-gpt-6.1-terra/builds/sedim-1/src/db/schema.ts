import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
export const classes = sqliteTable('school_classes', { id: text('id').primaryKey(), name: text('name').notNull(), code: text('code').notNull().unique(), teacherId: text('teacher_id').notNull() })
export const profiles = sqliteTable('school_profiles', { userId: text('user_id').primaryKey(), name: text('name').notNull(), role: text('role', { enum: ['teacher', 'student'] }).notNull(), classId: text('class_id') })
export const homework = sqliteTable('school_homework', { id: text('id').primaryKey(), classId: text('class_id').notNull(), text: text('text').notNull(), due: text('due').notNull() })
