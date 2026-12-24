// src/sedim/chat/types.ts

export interface Conversation {
  id: string
  title: string | null
  /** Both user ids of a one-to-one conversation, so a pair can only have one. Null for groups. */
  directKey: string | null
  /** Number of the newest message. Messages count up from 1 in each conversation. */
  lastSeq: number
  createdAt: Date
  updatedAt: Date
}

export interface Member {
  conversationId: string
  userId: string
  name: string
  role: 'owner' | 'member'
  /** Messages up to this number are from before they joined, and stay hidden from them. */
  joinedSeq: number
  lastReadSeq: number
}

export interface StoredMessage {
  id: string
  conversationId: string
  seq: number
  senderId: string
  /** Chosen by the sender's browser. Sending the same one twice stores one message. */
  clientId: string
  body: string
  /** The earlier message of this conversation that this one answers. */
  replyToId: string | null
  createdAt: Date
  editedAt: Date | null
  deletedAt: Date | null
}

/** A message as one member sees it. */
export interface Message extends Omit<StoredMessage, 'clientId' | 'replyToId'> {
  replyTo: { id: string; body: string } | null
}

export interface MessageRange {
  after?: number | undefined
  before?: number | undefined
  limit: number
}

/** What chat needs from the database. Every write here is atomic. */
export interface ChatDb {
  createConversation(conversation: Conversation, members: Member[]): Promise<void>
  findConversation(id: string): Promise<Conversation | null>
  findDirect(directKey: string): Promise<Conversation | null>
  /** All of the user's conversations, newest activity first. */
  listConversations(userId: string): Promise<Conversation[]>
  /** Does nothing if they are a member already. */
  addMember(member: Member): Promise<void>
  /** Makes the longest-standing member the owner if no owner is left. */
  removeMember(conversationId: string, userId: string): Promise<void>
  findMember(conversationId: string, userId: string): Promise<Member | null>
  listMembers(conversationIds: string[]): Promise<Member[]>
  /** Never moves back. */
  setRead(conversationId: string, userId: string, seq: number): Promise<void>
  /** Stores the message, makes it the newest one and marks it as read by its sender. */
  appendMessage(message: StoredMessage): Promise<void>
  findMessage(id: string): Promise<StoredMessage | null>
  findMessages(ids: string[]): Promise<StoredMessage[]>
  findSent(conversationId: string, senderId: string, clientId: string): Promise<StoredMessage | null>
  /** Oldest first. With `after` the ones right after it, else the newest ones. */
  listMessages(conversationId: string, range: MessageRange): Promise<StoredMessage[]>
  /** The newest message of each conversation. */
  listLastMessages(conversationIds: string[]): Promise<StoredMessage[]>
  updateMessage(id: string, change: Pick<StoredMessage, 'body' | 'editedAt' | 'deletedAt'>): Promise<void>
  block(blockerId: string, blockedId: string): Promise<void>
  unblock(blockerId: string, blockedId: string): Promise<void>
  listBlocked(blockerId: string): Promise<string[]>
  /** True if either one blocked the other. */
  isBlocked(a: string, b: string): Promise<boolean>
}

export type ChatEvent =
  | { type: 'message'; message: Message }
  | { type: 'message-changed'; message: Message }
  | { type: 'read'; conversationId: string; userId: string; seq: number }
  | { type: 'typing'; conversationId: string; userId: string }
  /** Members or title changed, or it is new. Load it again. */
  | { type: 'conversation'; conversationId: string }
  | { type: 'left'; conversationId: string }
