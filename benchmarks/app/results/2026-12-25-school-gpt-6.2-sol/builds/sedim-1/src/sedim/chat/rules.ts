import { ChatError, type ChatRules } from './service'
import { profileOf } from '../../school'

const blockedWords = (process.env.BLOCKED_WORDS ?? '').split(',')
  .map(word => word.trim())
  .filter(Boolean)
  .sort((a, b) => b.length - a.length)
  .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))

const wordCharacter = '[\\p{L}\\p{M}\\p{N}_]'
const blockedPattern = blockedWords.length
  ? new RegExp(`(?<!${wordCharacter})(?:${blockedWords.join('|')})(?!${wordCharacter})`, 'giu')
  : null

export const chatRules: ChatRules = {
  limits: { messageLength: 500 },
  ownersDelete: false,
  nameOf: async ({ id }) => {
    const profile = await profileOf(id)
    if (!profile) throw new ChatError(403, 'profile-required')
    return profile.name
  },
  mayTalk: async (me, other) => {
    const [sender, recipient] = await Promise.all([profileOf(me.id), profileOf(other.id)])
    if (!sender || !recipient) return false
    return sender.role === 'teacher' || recipient.role === 'teacher' ||
      sender.classId === recipient.classId
  },
  beforeSend: ({ body }) => blockedPattern ? body.replace(blockedPattern, '***') : body,
}
