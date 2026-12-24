import { eq } from 'drizzle-orm'
import { db } from '../../db'
import { profiles } from '../../db/schema'
import type { ChatRules } from './service'

const isTeam = (email: string) => {
  const domain = process.env['TEAM_DOMAIN']?.trim().toLowerCase()
  return !!domain && email.toLowerCase().split('@').pop() === domain
}

export const chatRules: ChatRules = {
  nameOf: async ({ id }) => (await db.select().from(profiles).where(eq(profiles.userId, id)))[0]?.name ?? '',
  mayTalk: (me, other) => isTeam(me.email) || isTeam(other.email),
  limits: { messageLength: 1000 },
  beforeSend: ({ body }) => body.replace(/(?<![\d])(?:\d[ -]?){12,18}\d(?![\d])/g, '[card removed]'),
}
