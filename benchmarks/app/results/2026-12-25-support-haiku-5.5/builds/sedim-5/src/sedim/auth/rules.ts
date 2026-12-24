// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { AuthRules } from './adapters/framework/framework-config'
import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import { validName } from '../../team'

export const authRules: AuthRules = {
  // Every email the app sends goes through sendMail.
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),

  // Signup needs a name (1 to 60 characters) and acceptTerms: true. Otherwise: 400, no account.
  beforeSignup: async ({ input }) => {
    if (validName(input['name']) === null) return { status: 400, error: 'name-invalid' }
    if (input['acceptTerms'] !== true) return { status: 400, error: 'terms-required' }
  },

  // Runs once the account exists: store the name and send the Welcome email.
  afterSignup: async (user, { input }) => {
    const name = validName(input['name'])
    if (name === null) throw new Error('afterSignup ran without a valid name')
    await db.insert(profiles).values({ userId: String(user.id), name })
    sendMail({ to: user.email, subject: 'Welcome', text: `Welcome to the app, ${name}.` })
  },
}
