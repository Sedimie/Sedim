import { db } from '../../db'
import { sendMail } from '../../mailer'
import { profiles } from '../../profiles'
import type { AuthRules } from './adapters/framework/framework-config'

const cleanName = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

export const authRules: AuthRules = {
  confirmEmailBefore2fa: false,
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: ({ input }) => {
    const name = cleanName(input['name'])
    if (!name || name.length > 60) return { status: 400, error: 'name-required' }
    if (input['acceptTerms'] !== true) return { status: 400, error: 'terms-required' }
  },
  afterSignup: async (user, { input }) => {
    const name = cleanName(input['name'])
    await db.insert(profiles).values({ userId: user.id, name })
    sendMail({ to: user.email, subject: 'Welcome', text: `Welcome, ${name}!` })
  },
}
