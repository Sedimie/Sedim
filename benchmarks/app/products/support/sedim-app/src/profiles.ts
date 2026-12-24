import { eq } from 'drizzle-orm'
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { db } from './db'

export const profiles = sqliteTable('profiles', { userId: text('user_id').primaryKey(), name: text('name').notNull() })

export const nameOf = async (userId: string) => (await db.select().from(profiles).where(eq(profiles.userId, userId)))[0]?.name ?? 'User'
export const isTeam = (email: string) => email.slice(email.lastIndexOf('@') + 1) === process.env['TEAM_DOMAIN']?.toLowerCase()
