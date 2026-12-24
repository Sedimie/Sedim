import { isTeam, nameOf } from '../../profiles'
import type { ChatRules } from './service'

export const chatRules: ChatRules = {
  limits: { messageLength: 1000 },
  nameOf: ({ id }) => nameOf(id),
  mayTalk: (me, other) => isTeam(me.email) || isTeam(other.email),
  beforeSend: ({ body }) => body.replace(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, '[card removed]'),
}
