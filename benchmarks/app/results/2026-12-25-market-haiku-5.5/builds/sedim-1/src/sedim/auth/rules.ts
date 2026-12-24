// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { AuthRules } from './adapters/framework/framework-config'
import { db } from '../../db/index'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import { checkProfile } from '../../kram/validate'

export const authRules: AuthRules = {
  // All auth mail goes through the app's own mailer (src/mailer.ts), not SMTP.
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),

  // Signup needs a displayName (2 to 30 characters) and a country (DE, AT or CH). Nothing is created otherwise.
  beforeSignup: ({ input }) => {
    const checked = checkProfile(input)
    if (!checked.ok) return { status: 400, error: checked.error }
  },

  afterSignup: async (user, { input }) => {
    const checked = checkProfile(input)
    if (!checked.ok) throw new Error('profile input changed between checks')
    await db.insert(profiles).values({
      userId: user.id,
      displayName: checked.value.displayName,
      country: checked.value.country,
      createdAt: new Date(),
    })
  },

  // Kept on: turning on 2FA needs a confirmed email address. Without it, anyone could sign up with
  // someone else's address, enable 2FA, and lock the owner out. The apps must call
  // POST /auth/verify-email/request after signup, before POST /auth/totp/setup.
  confirmEmailBefore2fa: true,
}
