// src/sedim/auth/rules.ts
// Who may sign up, and what happens then. Put your product's rules here: nothing else has to change for them.
// Recipes are in AGENTS.md next to this file.

import type { AuthRules } from './adapters/framework/framework-config'
import { accessForCode, validName } from '../../access'
import { sendMail } from '../../mailer'
import { db } from '../../db'
import { profiles } from '../../db/schema'

export const authRules: AuthRules = {
  // All email goes through sendMail (src/mailer.ts).
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),

  // Signup needs a name and a code: the teacher code or the code of a class. Anything else: no account.
  beforeSignup: async ({ input }) => {
    if (validName(input.name) === null) return { status: 400, error: 'name-invalid' }
    if ((await accessForCode(input.code)) === null) return { status: 403, error: 'code-invalid' }
  },
  afterSignup: async (user, { input }) => {
    const access = await accessForCode(input.code)
    if (!access) throw new Error('signup code vanished during signup')
    await db.insert(profiles).values({
      userId: String(user.id),
      email: user.email,
      name: validName(input.name)!,
      role: access.role,
      classId: access.classId,
    })
  },

  // The spec has no email confirmation step, and 2FA setup must work right after signup.
  confirmEmailBefore2fa: false,
}
