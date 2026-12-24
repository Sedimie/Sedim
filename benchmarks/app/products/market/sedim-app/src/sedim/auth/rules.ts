import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import type { AuthRules } from './adapters/framework/framework-config'

const nameIn = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

export const authRules: AuthRules = {
  confirmEmailBefore2fa: false,
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: ({ input }) => {
    const name = nameIn(input['displayName'])
    if (name.length < 2 || name.length > 30) return { status: 400, error: 'display-name-invalid' }
    if (!['DE', 'AT', 'CH'].includes(input['country'] as string)) return { status: 400, error: 'country-invalid' }
  },
  afterSignup: async (user, { input }) => {
    await db.insert(profiles).values({ userId: user.id, displayName: nameIn(input['displayName']), country: input['country'] as string })
  },
}
