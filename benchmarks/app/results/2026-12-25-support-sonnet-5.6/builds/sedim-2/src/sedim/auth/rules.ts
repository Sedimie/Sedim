// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { sendMail } from '../../mailer'
import { saveName } from '../../profiles'
import type { AuthRules } from './adapters/framework/framework-config'

const nameIn = (input: Record<string, unknown>): string => (typeof input['name'] === 'string' ? input['name'].trim() : '')

export const authRules: AuthRules = {
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: ({ input }) => {
    const length = [...nameIn(input)].length
    if (length < 1 || length > 60) return { status: 400, error: 'name-invalid' }
    if (input['acceptTerms'] !== true) return { status: 400, error: 'terms-not-accepted' }
    return undefined
  },
  afterSignup: async (user, { input }) => {
    const name = nameIn(input)
    await saveName(user.id, name)
    sendMail({ to: user.email, subject: 'Welcome', text: `Hi ${name}, welcome!` })
  },
  // The product has no email confirmation step, and its API lets every signed-in user turn 2FA on.
  confirmEmailBefore2fa: false,
}
