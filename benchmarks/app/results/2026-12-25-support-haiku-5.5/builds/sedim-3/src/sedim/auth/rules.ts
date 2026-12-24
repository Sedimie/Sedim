// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { AuthRules } from './adapters/framework/framework-config'
import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'

/** The name from a signup, trimmed: 1 to 60 characters. Null when it is not valid. */
function cleanName(input: Record<string, unknown>): string | null {
  const name = typeof input['name'] === 'string' ? input['name'].trim() : ''
  const length = [...name].length
  return length >= 1 && length <= 60 ? name : null
}

export const authRules: AuthRules = {
  // Every email the app sends goes through src/mailer.ts
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),

  beforeSignup: async ({ input }) => {
    if (cleanName(input) === null) return { status: 400, error: 'name-invalid' }
    if (input['acceptTerms'] !== true) return { status: 400, error: 'terms-required' }
  },

  afterSignup: async (user, { input }) => {
    const name = cleanName(input)
    if (name === null) throw new Error('afterSignup without a valid name')
    await db.insert(profiles).values({ userId: String(user.id), name })
    sendMail({ to: user.email, subject: 'Welcome', text: `Welcome, ${name}!\n` })
  },

  // The API lets a signed-in account turn on two-factor at once, with no email step.
  // Trade-off: someone who signs up with another person's address can turn on 2FA and lock the owner out.
  confirmEmailBefore2fa: false,
}
