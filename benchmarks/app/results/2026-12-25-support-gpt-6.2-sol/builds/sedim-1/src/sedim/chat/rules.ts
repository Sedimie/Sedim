import { isTeam, nameOf } from '../../profiles'
import type { ChatRules } from './service'

export const chatRules: ChatRules = {
  nameOf: async ({ id, email }) => (await nameOf(id)) ?? email.split('@')[0],
  mayTalk: (me, other) => isTeam(me.email) || isTeam(other.email),
  ownersDelete: false,
  limits: { messageLength: 1000 },
  beforeSend: ({ body }) => body.replace(/\d(?:[ -]*\d)*/g, (candidate) => {
    const digits = candidate.replace(/\D/g, '').length
    return digits >= 13 && digits <= 19 ? '[card removed]' : candidate
  }),
}
