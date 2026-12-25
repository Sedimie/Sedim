// src/sedim/notifications/types.ts

// #if push
import type { PushDb } from './push.js'
// #endif

export type Channel = 'inbox' | 'email' | 'push'

/** One entry in the inbox of one person. */
export interface Notification {
  id: string
  userId: string
  kind: string
  title: string
  body: string
  url: string | null
  createdAt: Date
  readAt: Date | null
}

/** What someone chose for one kind and channel. There is none as long as they leave the default. */
export interface Setting {
  userId: string
  kind: string
  channel: Channel
  isOn: boolean
}

/** The place of a notification in the inbox, which is sorted by time. */
export type Place = Pick<Notification, 'id' | 'createdAt'>

// #if push
export interface NotificationsDb extends PushDb {}
// #endif
export interface NotificationsDb {
  /** Leaves out those whose id is there already. */
  add(notifications: Notification[]): Promise<void>
  /** The newest first, and only older ones than `before`. */
  list(userId: string, limit: number, before?: Place): Promise<Notification[]>
  countUnread(userId: string): Promise<number>
  /** Those with one of these ids, or everything up to a time. */
  markRead(userId: string, which: { ids: string[] } | { until: Date }): Promise<void>
  removeBefore(date: Date): Promise<void>
  /** Of one kind, or of all. */
  listSettings(userIds: string[], kind?: string): Promise<Setting[]>
  saveSetting(setting: Setting): Promise<void>
  /** Everything about a person. */
  removeUser(userId: string): Promise<void>
}
