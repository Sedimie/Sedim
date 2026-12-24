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
export interface Message {
  id: string
  conversationId: string
  seq: number
  senderId: string
  /** Chosen by the sender's browser. Sending the same one twice stores one message. */
  clientId: string
  body: string
  replyToId: string | null
  createdAt: Date
  editedAt: Date | null
  deletedAt: Date | null
}

/** A message as one member gets to see it. */
export interface MessageView {
  id: string
  conversationId: string
  seq: number
  senderId: string
  body: string
  replyTo: { id: string; body: string } | null
  createdAt: Date
  editedAt: Date | null
  deletedAt: Date | null
}

export interface MessageRange {
  after?: number | undefined
  before?: number | undefined
  limit: number
}

/** What chat needs from the database. */
export interface ChatDb {
  /** Stores the conversation and its members together. Does nothing for what exists already. */
  createConversation(conversation: Conversation, members: Member[]): Promise<void>
  findConversation(id: string): Promise<Conversation | null>
  findDirect(directKey: string): Promise<Conversation | null>
  /** The user's conversations, newest activity first. */
  listConversations(userId: string): Promise<Conversation[]>
  /** Adds the ones that are not members yet. */
  addMembers(members: Member[]): Promise<void>
  removeMember(conversationId: string, userId: string): Promise<void>
  setOwner(conversationId: string, userId: string): Promise<void>
  findMember(conversationId: string, userId: string): Promise<Member | null>
  /** In the order they were added. */
  listMembers(conversationId: string): Promise<Member[]>
  /** The members of every conversation the user is in. */
  listPeers(userId: string): Promise<Member[]>
  /** Never moves back. */
  setRead(conversationId: string, userId: string, seq: number): Promise<void>
  /** Stores the message and makes its number the newest one of the conversation, together. */
  insertMessage(message: Message): Promise<void>
  findMessage(id: string): Promise<Message | null>
  findMessages(ids: string[]): Promise<Message[]>
  findSent(conversationId: string, senderId: string, clientId: string): Promise<Message | null>
  /** Oldest first. With `after` the ones right after it, else the newest ones. */
  listMessages(conversationId: string, range: MessageRange): Promise<Message[]>
  /** The newest message of each of the user's conversations. */
  listLastMessages(userId: string): Promise<Message[]>
  /** How many messages of others the user has not read, for each conversation that has any. */
  countUnread(userId: string): Promise<{ conversationId: string; unread: number }[]>
  updateMessage(id: string, change: Pick<Message, 'body' | 'editedAt' | 'deletedAt'>): Promise<void>
  block(blockerId: string, blockedId: string): Promise<void>
  unblock(blockerId: string, blockedId: string): Promise<void>
  listBlocked(blockerId: string): Promise<string[]>
  /** True if either one blocked the other. */
  isBlocked(a: string, b: string): Promise<boolean>
}

export type ChatEvent =
  | { type: 'message'; message: MessageView }
  | { type: 'message-changed'; message: MessageView }
  | { type: 'read'; conversationId: string; userId: string; seq: number }
  | { type: 'typing'; conversationId: string; userId: string }
  /** Members or title changed, or it is new. Load it again. */
  | { type: 'conversation'; conversationId: string }
  | { type: 'left'; conversationId: string }
