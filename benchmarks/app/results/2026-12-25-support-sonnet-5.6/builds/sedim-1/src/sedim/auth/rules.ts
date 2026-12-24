// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { sendMail } from '../../mailer'
import { saveName } from '../../product/profiles'
import type { AuthRules } from './adapters/framework/framework-config'

const cleanName = (name: unknown) => (typeof name === 'string' ? name.trim() : '')

export const authRules: AuthRules = {
  sendEmail: async ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: async ({ input }) => {
    const length = [...cleanName(input['name'])].length
    if (length < 1 || length > 60) return { status: 400, error: 'name-invalid' }
    if (input['acceptTerms'] !== true) return { status: 400, error: 'terms-not-accepted' }
  },
  afterSignup: async (user, { input }) => {
    const name = cleanName(input['name'])
    await saveName(user.id, name)
    sendMail({ to: user.email, subject: 'Welcome', text: `Welcome, ${name}!` })
  },
  // The product has no email confirmation step, and two-factor has to work right after signup.
  confirmEmailBefore2fa: false,
}
