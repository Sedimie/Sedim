// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import { db } from '../../db/index'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import { textBetween } from '../../text'
import type { AuthRules } from './adapters/framework/framework-config'

const COUNTRIES = ['DE', 'AT', 'CH'] as const

function readProfile(input: Record<string, unknown>) {
  const displayName = textBetween(input['displayName'], 2, 30)
  const country = COUNTRIES.find(c => c === input['country'])
  return displayName && country ? { displayName, country } : null
}

export const authRules: AuthRules = {
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: ({ input }) => {
    if (!readProfile(input)) return { status: 400, error: 'profile-invalid' }
  },
  afterSignup: async (user, { input }) => {
    await db.insert(profiles).values({ userId: user.id, ...readProfile(input)! })
  },
  // Kram has no step that confirms email addresses
  confirmEmailBefore2fa: false,
}
