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

/** A message as it is stored. */
export interface StoredMessage {
  id: string
  conversationId: string
  seq: number
  senderId: string
  /** Chosen by the sender's browser. Sending the same one twice stores one message. */
  clientId: string
  body: string
  /** The message this one answers. */
  replyToId: string | null
  createdAt: Date
  editedAt: Date | null
  deletedAt: Date | null
}

/** A message as one member sees it. The quoted text is looked up each time, so it follows edits and deletion. */
export type Message = Omit<StoredMessage, 'replyToId'> & { replyTo: { id: string; body: string } | null }

export interface MessageRange {
  after?: number | undefined
  before?: number | undefined
  limit: number
}

/** What chat needs from the database. */
export interface ChatDb {
  createConversation(conversation: Conversation): Promise<void>
  findConversation(id: string): Promise<Conversation | null>
  findDirect(directKey: string): Promise<Conversation | null>
  /** The user's conversations, newest activity first. */
  listConversations(userId: string): Promise<Conversation[]>
  /** Adds the ones that are not members yet. */
  addMembers(members: Member[]): Promise<void>
  removeMember(conversationId: string, userId: string): Promise<void>
  setOwner(conversationId: string, userId: string): Promise<void>
  findMember(conversationId: string, userId: string): Promise<Member | null>
  listMembers(conversationIds: string[]): Promise<Member[]>
  /** Never moves back. */
  setRead(conversationId: string, userId: string, seq: number): Promise<void>
  /** Takes the next message number. Must be atomic: two callers never get the same one. */
  nextSeq(conversationId: string): Promise<number>
  /** Returns false if this sender already used this clientId here. */
  insertMessage(message: StoredMessage): Promise<boolean>
  findMessage(id: string): Promise<StoredMessage | null>
  findMessages(ids: string[]): Promise<StoredMessage[]>
  findSent(conversationId: string, senderId: string, clientId: string): Promise<StoredMessage | null>
  /** Oldest first. With `after` the ones right after it, else the newest ones. */
  listMessages(conversationId: string, range: MessageRange): Promise<StoredMessage[]>
  /** The newest message of each conversation. */
  listLastMessages(conversationIds: string[]): Promise<StoredMessage[]>
  /** Messages from others that this member has not read and that still have their text. */
  countUnread(userId: string): Promise<{ conversationId: string; unread: number }[]>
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
