// src/sedim/chat/types.ts

export interface Conversation {
  id: string
  title: string | null
  /** Both user ids of a one-to-one conversation, so a pair can only have one. Null for groups. */
  directKey: string | null
  /** Only the owner writes, everyone else reads. */
  announcement: boolean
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
  /** The message it answers. */
  replyToId: string | null
  createdAt: Date
  editedAt: Date | null
  deletedAt: Date | null
}

/** What is known about an attachment. Its bytes are in the FileStore. */
export interface ChatFile {
  id: string
  conversationId: string
  uploaderId: string
  /** Null until the message is sent. */
  messageId: string | null
  name: string
  type: string
  size: number
  createdAt: Date
}

export interface Reaction {
  messageId: string
  userId: string
  emoji: string
}

/** A message as one reader may see it. */
export interface MessageView extends Omit<Message, 'replyToId'> {
  /** The text is empty if it was deleted, or is from before the reader joined. */
  replyTo: { id: string; senderId: string | null; body: string } | null
  files: Pick<ChatFile, 'id' | 'name' | 'type' | 'size'>[]
  reactions: { emoji: string; userIds: string[] }[]
}

export interface MessageRange {
  after?: number | undefined
  before?: number | undefined
  limit: number
}

/** What chat needs from the database. */
// #if push
/** A browser that gets notifications. */
export interface PushDevice {
  /** Where its push service takes them. */
  endpoint: string
  userId: string
  sessionId: string
  p256dh: string
  auth: string
}

// #endif
export interface ChatDb {
  createConversation(conversation: Conversation): Promise<void>
  findConversation(id: string): Promise<Conversation | null>
  findDirect(directKey: string): Promise<Conversation | null>
  /** The user's conversations, newest activity first. */
  listConversations(userId: string, before: Date | undefined, limit: number): Promise<Conversation[]>
  /** Adds the ones that are not members yet. */
  addMembers(members: Member[]): Promise<void>
  removeMember(conversationId: string, userId: string): Promise<void>
  setOwner(conversationId: string, userId: string): Promise<void>
  findMember(conversationId: string, userId: string): Promise<Member | null>
  listMembers(conversationIds: string[]): Promise<Member[]>
  /** Never moves back. */
  setRead(conversationId: string, userId: string, seq: number): Promise<void>
  /**
   * Gives the message the next number, stores it and marks it as read by its sender. Two messages never get the
   * same number. Returns null if this sender already used this clientId here.
   */
  addMessage(message: Omit<Message, 'seq'>): Promise<number | null>
  findMessage(id: string): Promise<Message | null>
  findMessages(ids: string[]): Promise<Message[]>
  findSent(conversationId: string, senderId: string, clientId: string): Promise<Message | null>
  /** Oldest first. With `after` the ones right after it, else the newest ones. */
  listMessages(conversationId: string, range: MessageRange): Promise<Message[]>
  /** The newest message of each conversation. */
  listLastMessages(conversations: Conversation[]): Promise<Message[]>
  /** Leaves a deleted message as it is, so an edit cannot bring it back. */
  updateMessage(id: string, change: Pick<Message, 'body' | 'editedAt' | 'deletedAt'>): Promise<void>
  /** Messages with this text, newest first, in the conversations the user is in now. */
  searchMessages(userId: string, text: string, range: { conversationId?: string | undefined; before?: Date | undefined; limit: number }): Promise<Message[]>

  addReaction(reaction: Reaction): Promise<void>
  removeReaction(reaction: Reaction): Promise<void>
  listReactions(messageIds: string[]): Promise<Reaction[]>

  addFile(file: ChatFile): Promise<void>
  findFile(id: string): Promise<ChatFile | null>
  listFiles(messageIds: string[]): Promise<ChatFile[]>
  /** Everything one person uploaded, or only what was uploaded before a time and never sent. */
  listUploads(uploaderId: string, unsentBefore?: Date): Promise<ChatFile[]>
  /** Ties the user's own unsent uploads to a message, and says how many. A file belongs to one message only. */
  attachFiles(ids: string[], message: Pick<Message, 'id' | 'conversationId' | 'senderId'>): Promise<number>
  /** Makes them unsent again, after a message that could not be stored. */
  detachFiles(messageId: string): Promise<void>
  removeFiles(ids: string[]): Promise<void>

  // #if push
  /** Replaces what is stored for the same endpoint. */
  savePushDevice(device: PushDevice): Promise<void>
  removePushDevice(endpoint: string): Promise<void>
  listPushDevices(userIds: string[]): Promise<PushDevice[]>

  // #endif
  /** Empties all messages of a person and removes their reactions, blocks and devices. */
  erasePerson(userId: string): Promise<void>

  block(blockerId: string, blockedId: string): Promise<void>
  unblock(blockerId: string, blockedId: string): Promise<void>
  listBlocked(blockerId: string): Promise<string[]>
  /** True if either one blocked the other. */
  isBlocked(a: string, b: string): Promise<boolean>
}

export type ChatEvent =
  | { type: 'message'; message: MessageView }
  | { type: 'message-changed'; message: MessageView }
  | { type: 'reaction'; conversationId: string; messageId: string; userId: string; emoji: string; on: boolean }
  | { type: 'read'; conversationId: string; userId: string; seq: number }
  | { type: 'typing'; conversationId: string; userId: string }
  /** Members or title changed, or it is new. Load it again. */
  | { type: 'conversation'; conversationId: string }
  | { type: 'left'; conversationId: string }
