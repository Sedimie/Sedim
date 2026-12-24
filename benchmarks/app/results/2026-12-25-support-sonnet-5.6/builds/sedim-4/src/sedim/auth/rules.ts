// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { sendMail } from '../../mailer'
import { cleanName, saveName } from '../../profiles'
import type { AuthRules } from './adapters/framework/framework-config'

export const authRules: AuthRules = {
  sendEmail: async ({ to, subject, text }) => sendMail({ to, subject, text }),
  // The product has no email confirmation step, and two-factor must work right after signup.
  confirmEmailBefore2fa: false,
  beforeSignup: async ({ input }) => {
    if (!cleanName(input['name'])) return { status: 400, error: 'name-invalid' }
    if (input['acceptTerms'] !== true) return { status: 400, error: 'terms-not-accepted' }
    return undefined
  },
  afterSignup: async (user, { input }) => {
    const name = cleanName(input['name'])!
    await saveName(user.id, name)
    try {
      sendMail({ to: user.email, subject: 'Welcome', text: `Hi ${name}, welcome!` })
    } catch (error) {
      // The account exists already, so a mail problem must not fail the signup.
      console.error('welcome email failed', error)
    }
  },
}
