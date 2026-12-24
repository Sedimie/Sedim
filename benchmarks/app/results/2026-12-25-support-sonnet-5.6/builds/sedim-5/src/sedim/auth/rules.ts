// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { sendMail } from '../../mailer'
import { saveName } from '../../profiles'
import type { AuthRules } from './adapters/framework/framework-config'

const nameFrom = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

export const authRules: AuthRules = {
  sendEmail: async ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: async ({ input }) => {
    const length = [...nameFrom(input['name'])].length
    if (length < 1 || length > 60) return { status: 400, error: 'name-invalid' }
    if (input['acceptTerms'] !== true) return { status: 400, error: 'terms-not-accepted' }
    return undefined
  },
  afterSignup: async (user, { input }) => {
    const name = nameFrom(input['name'])
    await saveName(user.id, name)
    try {
      sendMail({ to: user.email, subject: 'Welcome', text: `Hello ${name}, welcome!` })
    } catch (error) {
      // the account exists by now, so the signup still succeeds
      console.error('welcome email failed', error)
    }
  },
  // The product has no step to confirm an address, and two-factor has to work without one
  confirmEmailBefore2fa: false,
}
