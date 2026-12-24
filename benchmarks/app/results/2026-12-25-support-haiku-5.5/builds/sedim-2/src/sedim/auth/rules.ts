// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import type { AuthRules } from './adapters/framework/framework-config'

/** The name as stored: trimmed. Returns '' when the input is not a string. */
function cleanName(input: unknown): string {
  return typeof input === 'string' ? input.trim() : ''
}

export const authRules: AuthRules = {
  // Every email goes through the product's mailer, never another transport.
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),

  beforeSignup: ({ input }) => {
    const name = cleanName(input['name'])
    if ([...name].length < 1 || [...name].length > 60) return { status: 400, error: 'name-invalid' }
    if (input['acceptTerms'] !== true) return { status: 400, error: 'terms-required' }
  },

  afterSignup: async (user, { input }) => {
    const name = cleanName(input['name'])
    await db.insert(profiles).values({ userId: String(user.id), name })
    sendMail({ to: user.email, subject: 'Welcome', text: `Welcome, ${name}!\n` })
  },

  // The spec turns two-factor on for any signed-in account, with no email confirmation first.
  confirmEmailBefore2fa: false,
}
