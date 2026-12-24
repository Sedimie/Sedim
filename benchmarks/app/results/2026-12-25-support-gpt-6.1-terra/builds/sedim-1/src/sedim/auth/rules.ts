import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import type { AuthRules } from './adapters/framework/framework-config'

export const authRules: AuthRules = {
  confirmEmailBefore2fa: false,
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: async ({ input }) => {
    if (typeof input.name !== 'string' || input.name.trim().length < 1 || input.name.length > 60 || input.acceptTerms !== true) {
      return { status: 400, error: 'invalid-profile' }
    }
  },
  afterSignup: async (user, { input }) => {
    const name = (input.name as string).trim()
    await db.insert(profiles).values({ userId: user.id, name })
    sendMail({ to: user.email, subject: 'Welcome', text: `Welcome, ${name}!` })
  },
}
