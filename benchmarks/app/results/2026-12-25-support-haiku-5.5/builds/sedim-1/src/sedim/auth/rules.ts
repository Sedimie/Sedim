// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { AuthRules } from './adapters/framework/framework-config'
import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'

export const authRules: AuthRules = {
  // Every email the app sends goes through sendMail.
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),

  // Signup needs a name of 1 to 60 characters and acceptTerms: true. Refused before any account exists.
  beforeSignup: ({ input }) => {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (name.length < 1 || name.length > 60) return { status: 400, error: 'name-invalid' }
    if (input.acceptTerms !== true) return { status: 400, error: 'terms-required' }
  },

  // The name is stored with the account, and each new account gets one welcome email.
  afterSignup: async (user, { input }) => {
    const name = String(input.name).trim()
    await db.insert(profiles).values({ userId: user.id, name })
    sendMail({ to: user.email, subject: 'Welcome', text: `Hello ${name}, welcome!` })
  },

  // The spec turns two-factor on without a confirmed email address.
  confirmEmailBefore2fa: false,
}
