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
  /** Id of the message this one answers. */
  replyTo: string | null
  createdAt: Date
  editedAt: Date | null
  deletedAt: Date | null
}

/** A message as one member gets to see it. */
export interface MessageView extends Omit<Message, 'clientId' | 'replyTo'> {
  replyTo: { id: string; body: string } | null
}

export interface ConversationView {
  id: string
  title: string | null
  members: Pick<Member, 'userId'>[]
  unread: number
  lastMessage: MessageView | null
}

export interface MessageRange {
  after?: number | undefined
  before?: number | undefined
  limit: number
}

/** What chat needs from the database. */
export interface ChatDb {
  /** Stores the conversation and its first members, both or neither. */
  createConversation(conversation: Conversation, members: Member[]): Promise<void>
  findConversation(id: string): Promise<Conversation | null>
  findDirect(directKey: string): Promise<Conversation | null>
  /** The user's conversations, newest activity first. */
  listConversations(userId: string): Promise<Conversation[]>
  /** Does nothing if they are a member already. */
  addMember(member: Member): Promise<void>
  /** Removes the member and, in the same step, makes `newOwnerId` the owner. */
  removeMember(conversationId: string, userId: string, newOwnerId?: string): Promise<void>
  findMember(conversationId: string, userId: string): Promise<Member | null>
  /** In the order they joined. */
  listMembers(conversationIds: string[]): Promise<Member[]>
  /** Never moves back. */
  setRead(conversationId: string, userId: string, seq: number): Promise<void>
  /** Stores the message and makes it the newest of its conversation, both or neither. */
  addMessage(message: Message): Promise<void>
  findMessage(id: string): Promise<Message | null>
  findMessages(ids: string[]): Promise<Message[]>
  findSent(conversationId: string, senderId: string, clientId: string): Promise<Message | null>
  /** Oldest first, only those after `joinedSeq`. With `after` the ones right after it, else the newest ones. */
  listMessages(conversationId: string, joinedSeq: number, range: MessageRange): Promise<Message[]>
  /** The newest message of each of the user's conversations, if they may see it. */
  listLastMessages(userId: string): Promise<Message[]>
  /** Messages of others that the user has not read, per conversation. */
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
