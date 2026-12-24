import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import { roleFor, validName } from '../../people'
import type { AuthRules } from './adapters/framework/framework-config'

export const authRules: AuthRules = {
  sendEmail: async ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: async ({ input }) => {
    if (!validName(input['name'])) return { status: 400, error: 'name-invalid' }
    if (!(await roleFor(input['code']))) return { status: 403, error: 'code-invalid' }
  },
  afterSignup: async (user, { input }) => {
    const role = await roleFor(input['code'])
    await db.insert(profiles).values({ userId: user.id, name: input['name'] as string, ...role! })
  },
  // the spec has no step that confirms the email address before two-factor
  confirmEmailBefore2fa: false,
}
