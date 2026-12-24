// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { AuthRules } from './adapters/framework/framework-config'
import { db } from '../../db/index'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'

/** The name a signup gives: trimmed, 1 to 60 characters. Undefined when it is not valid. */
function validName(input: Record<string, unknown>): string | undefined {
  if (typeof input['name'] !== 'string') return undefined
  const name = input['name'].trim()
  const length = Array.from(name).length
  return length >= 1 && length <= 60 ? name : undefined
}

export const authRules: AuthRules = {
  // Every email the auth sends goes through our mailer.
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),

  // Signup needs a name and the terms. Otherwise: 400 and no account.
  beforeSignup: ({ input }) => {
    if (validName(input) === undefined) return { status: 400, error: 'name-invalid' }
    if (input['acceptTerms'] !== true) return { status: 400, error: 'terms-required' }
  },

  // Every new account: its profile, and one Welcome email.
  afterSignup: async (user, { input }) => {
    const name = validName(input) ?? ''
    await db.insert(profiles).values({ userId: String(user.id), name, termsAcceptedAt: new Date() })
    sendMail({ to: user.email, subject: 'Welcome', text: `Welcome, ${name}!` })
  },

  // The spec has no email confirmation step, so two-factor is available right after signup.
  confirmEmailBefore2fa: false,
}
