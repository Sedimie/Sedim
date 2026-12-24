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

export interface Message {
  id: string
  conversationId: string
  seq: number
  senderId: string
  /** Chosen by the sender's browser. Sending the same one twice stores one message. */
  clientId: string
  body: string
  /** Id of the message this one answers. */
  replyTo: string | null
  createdAt: Date
  editedAt: Date | null
  deletedAt: Date | null
}

/** A message as clients get it. */
export type MessageView = Omit<Message, 'clientId' | 'replyTo'> & {
  replyTo: { id: string; body: string } | null
}

export interface MessageRange {
  after?: number | undefined
  before?: number | undefined
  limit: number
}

/** What chat needs from the database. `only` narrows a user's conversations down to one. */
export interface ChatDb {
  /** Stores both or neither. */
  createConversation(conversation: Conversation, members: Member[]): Promise<void>
  findConversation(id: string): Promise<Conversation | null>
  findDirect(directKey: string): Promise<Conversation | null>
  /** The user's conversations, newest activity first. */
  listConversations(userId: string, only?: string): Promise<Conversation[]>
  addMember(member: Member): Promise<void>
  removeMember(conversationId: string, userId: string): Promise<void>
  setOwner(conversationId: string, userId: string): Promise<void>
  findMember(conversationId: string, userId: string): Promise<Member | null>
  listMembers(conversationId: string): Promise<Member[]>
  /** The members of the user's conversations. */
  listMembersSharedWith(userId: string, only?: string): Promise<Member[]>
  /** Never moves back. */
  setRead(conversationId: string, userId: string, seq: number): Promise<void>
  /** Messages of others, not deleted, that the user has not read, by conversation id. */
  countUnread(userId: string, only?: string): Promise<Map<string, number>>
  /** Stores the message and makes its number the newest of the conversation, both or neither. */
  addMessage(message: Message): Promise<void>
  findMessage(id: string): Promise<Message | null>
  findMessages(ids: string[]): Promise<Message[]>
  findSent(conversationId: string, senderId: string, clientId: string): Promise<Message | null>
  /** Oldest first. With `after` the ones right after it, else the newest ones. */
  listMessages(conversationId: string, range: MessageRange): Promise<Message[]>
  /** The newest message of each of the user's conversations. */
  listLastMessages(userId: string, only?: string): Promise<Message[]>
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
