import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import type { AuthRules } from './adapters/framework/framework-config'

export const authRules: AuthRules = {
  confirmEmailBefore2fa: false,
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: ({ input }) => {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || [...name].length > 60) return { status: 400, error: 'name-invalid' }
    if (input.acceptTerms !== true) return { status: 400, error: 'terms-required' }
  },
  afterSignup: async (user, { input }) => {
    const name = (input.name as string).trim()
    await db.insert(profiles).values({ userId: user.id, name })
    sendMail({ to: user.email, subject: 'Welcome', text: `Welcome, ${name}!` })
  },
}
