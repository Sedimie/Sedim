import type { AuthRules } from './adapters/framework/framework-config'
import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'

export const authRules: AuthRules = {
  confirmEmailBefore2fa: false,
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: async ({ input }) => {
    if (typeof input.displayName !== 'string' || input.displayName.length < 2 || input.displayName.length > 30 || !input.displayName.trim() || !['DE', 'AT', 'CH'].includes(input.country as string)) {
      return { status: 400, error: 'profile-invalid' }
    }
  },
  afterSignup: async (user, { input }) => {
    await db.insert(profiles).values({ userId: user.id, displayName: input.displayName as string, country: input.country as string })
  },
}
