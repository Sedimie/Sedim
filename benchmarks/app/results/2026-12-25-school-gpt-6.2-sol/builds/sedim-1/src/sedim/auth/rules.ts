import type { AuthRules } from './adapters/framework/framework-config'
import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import { enrollmentFor, trimmedText } from '../../school'

export const authRules: AuthRules = {
  sendEmail: async ({ to, subject, text }) => sendMail({ to, subject, text }),
  confirmEmailBefore2fa: false,
  beforeSignup: async ({ input }) => {
    if (!trimmedText(input.name, 60)) return { status: 400, error: 'name-invalid' }
    if (!await enrollmentFor(input.code)) return { status: 403, error: 'code-invalid' }
  },
  afterSignup: async (user, { input }) => {
    const name = trimmedText(input.name, 60)
    const enrollment = await enrollmentFor(input.code)
    if (!name || !enrollment) throw new Error('Signup enrollment is missing')
    await db.insert(profiles).values({ userId: user.id, name, ...enrollment })
  },
}
