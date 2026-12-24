import { profileOf } from '../../people'
import { censor } from '../../words'
import type { ChatRules } from './service'

export const chatRules: ChatRules = {
  nameOf: async ({ id }) => (await profileOf(id))!.name,
  limits: { messageLength: 500 },
  ownersDelete: false, // everybody deletes their own messages only
  blocking: false, // a student must not be able to shut out a teacher
  mayTalk: async (me, other) => {
    const [a, b] = await Promise.all([profileOf(me.id), profileOf(other.id)])
    if (!a || !b) return false
    return a.role === 'teacher' || b.role === 'teacher' || a.classId === b.classId
  },
  beforeSend: ({ body }) => censor(body),
}
