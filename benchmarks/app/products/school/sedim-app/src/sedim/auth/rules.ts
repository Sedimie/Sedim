import { db } from '../../db'
import { profiles } from '../../db/schema'
import { sendMail } from '../../mailer'
import { classOf, textIn } from '../../school'
import type { AuthRules } from './adapters/framework/framework-config'

export const authRules: AuthRules = {
  confirmEmailBefore2fa: false,
  sendEmail: ({ to, subject, text }) => sendMail({ to, subject, text }),
  beforeSignup: async ({ input }) => {
    if (!textIn(input['name'], 60)) return { status: 400, error: 'name-invalid' }
    if ((await classOf(input['code'])) === undefined) return { status: 403, error: 'code-invalid' }
  },
  afterSignup: async (user, { input }) => {
    await db.insert(profiles).values({ userId: user.id, name: textIn(input['name'], 60)!, classId: (await classOf(input['code'])) ?? null })
  },
}
