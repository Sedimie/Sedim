import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import type { AuthRules } from './adapters/framework/framework-config'

function signupProfile(input: Record<string, unknown>) {
  const { displayName, country } = input
  if (typeof displayName !== 'string' || !displayName.trim()
    || [...displayName].length < 2 || [...displayName].length > 30) return
  if (country !== 'DE' && country !== 'AT' && country !== 'CH') return
  return { displayName, country } as const
}

export const authRules: AuthRules = {
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),
  confirmEmailBefore2fa: false,
  beforeSignup: ({ input }) => {
    if (!signupProfile(input)) return { status: 400, error: 'invalid-profile' }
  },
  afterSignup: async ({ id }, { input }) => {
    const profile = signupProfile(input)
    if (!profile) throw new Error('Missing validated signup profile')
    await db.insert(profiles).values({ userId: id, ...profile })
  },
}
