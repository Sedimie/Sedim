import { describe, expect, it } from 'vitest'
import { type ChatConversation, type ChatMessage, mergeMessages, withMessage, withRead } from '../ui/chat-client'

const message = (seq: number, change: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m${seq}`,
  conversationId: 'c',
  seq,
  senderId: 'ann',
  clientId: `client-${seq}`,
  body: `${seq}`,
  replyTo: null, files: [], reactions: [],
  createdAt: new Date(seq * 1000).toISOString(),
  editedAt: null,
  deletedAt: null,
  ...change,
})
const seqs = (list: ChatMessage[]) => list.map(m => m.seq)
const member = (userId: string, lastReadSeq: number) => ({ userId, name: userId, role: 'member' as const, lastReadSeq })
const talk: ChatConversation = {
  id: 'c', title: null, isDirect: true, announcement: false, lastSeq: 3, updatedAt: message(3).createdAt, unread: 0,
  members: [member('ann', 3), member('ben', 1)], lastMessage: message(3),
}
const readBy = (c: ChatConversation, id: string) => c.members.find(m => m.userId === id)?.lastReadSeq

describe('mergeMessages', () => {
  it('sorts by number and keeps one of each', () => {
    expect(seqs(mergeMessages([message(1), message(3)], [message(2), message(3)]))).toEqual([1, 2, 3])
  })

  it('does not let a late answer undo an edit or bring back a deleted message', () => {
    const edited = message(1, { body: 'new', editedAt: '2026-01-01' })
    const deleted = message(2, { body: '', deletedAt: '2026-01-01' })
    expect(mergeMessages([edited, deleted], [message(1), message(2)])).toEqual([edited, deleted])
  })

  it('never shows a hole after missing more than a page', () => {
    expect(seqs(mergeMessages([message(1)], [message(60), message(61)]))).toEqual([60, 61])
  })
})

describe('the conversation list', () => {
  it('counts every message of a burst', () => {
    const after = [4, 5, 6].reduce<ChatConversation>((c, seq) => withMessage(c, 'ben', message(seq), true), { ...talk, members: [member('ann', 3), member('ben', 3)] })
    expect(after).toMatchObject({ unread: 3, lastSeq: 6, lastMessage: { seq: 6 } })
  })

  it('takes an answer as read', () => {
    const after = withMessage(talk, 'ann', message(4, { senderId: 'ben' }), true)
    expect(readBy(after, 'ben')).toBe(4)
    expect(after.unread).toBe(1)
  })

  it('never moves a read mark back, and an edit is not unread', () => {
    expect(readBy(withRead(talk, 'ann', 'ann', 2), 'ann')).toBe(3)
    expect(withMessage(talk, 'ann', message(3, { body: 'x' }), false)).toMatchObject({ unread: 0, lastMessage: { body: 'x' } })
  })
})
