import { eq } from 'drizzle-orm'
import type { AuthRules } from './adapters/framework/framework-config'
import { db } from '../../db'
import { classes, profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
export const authRules: AuthRules = {
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),
  confirmEmailBefore2fa: false,
  beforeSignup: async ({ input }) => {
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 60) return { status: 400, error: 'name-invalid' }
    if (typeof input.code !== 'string' || !input.code) return { status: 403, error: 'code-invalid' }
    if (process.env['TEACHER_CODE'] && input.code === process.env['TEACHER_CODE']) return
    if (!(await db.select().from(classes).where(eq(classes.code, input.code)).limit(1)).length) return { status: 403, error: 'code-invalid' }
  },
  afterSignup: async (user, { input }) => {
    const teacher = !!process.env['TEACHER_CODE'] && input.code === process.env['TEACHER_CODE']
    const found = teacher ? [] : await db.select().from(classes).where(eq(classes.code, input.code as string)).limit(1)
    await db.insert(profiles).values({ userId: user.id, name: (input.name as string).trim(), role: teacher ? 'teacher' : 'student', classId: teacher ? null : found[0]!.id })
  },
}
