// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import type { AuthRules } from './adapters/framework/framework-config'

const nameFrom = (input: { name?: unknown }) => (typeof input.name === 'string' ? input.name.trim() : '')

export const authRules: AuthRules = {
  sendEmail: async ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: async ({ input }) => {
    const length = [...nameFrom(input)].length
    if (length < 1 || length > 60) return { status: 400, error: 'name-invalid' }
    if (input.acceptTerms !== true) return { status: 400, error: 'terms-not-accepted' }
  },
  afterSignup: async (user, { input }) => {
    const name = nameFrom(input)
    await db.insert(profiles).values({ userId: user.id, name })
    try {
      sendMail({ to: user.email, subject: 'Welcome', text: `Hello ${name}, welcome! Your account is ready.` })
    } catch (error) {
      // The account exists already, so a mail problem must not turn the signup into an error
      console.error('welcome email failed', error)
    }
  },
  // The login API has no step to confirm an address before two-factor setup
  confirmEmailBefore2fa: false,
}
