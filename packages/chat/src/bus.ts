// src/sedim/chat/bus.ts
// Carries events to the open browser tabs of a user. The database stays the source of truth:
// a lost event shows up as a gap in the message numbers, and the browser loads what is missing.

import type { ChatEvent } from './types.js'

export type Listener = (event: ChatEvent) => void

export interface Bus {
  publish(userIds: string[], event: ChatEvent): Promise<void>
  /** Resolves once events arrive. Returns the function that stops it. */
  subscribe(userId: string, listener: Listener): Promise<() => void>
}

/** For one server process. */
export class MemoryBus implements Bus {
  private listeners = new Map<string, Set<Listener>>()

  async publish(userIds: string[], event: ChatEvent): Promise<void> {
    for (const userId of userIds) for (const listener of this.listeners.get(userId) ?? []) listener(event)
  }

  async subscribe(userId: string, listener: Listener): Promise<() => void> {
    const set = this.listeners.get(userId) ?? new Set()
    this.listeners.set(userId, set.add(listener))
    return () => {
      set.delete(listener)
      if (set.size === 0 && this.listeners.get(userId) === set) this.listeners.delete(userId)
    }
  }
}

// #if redis
/** The part of an ioredis client used here. */
export interface RedisLike {
  publish(channel: string, message: string): Promise<unknown>
  subscribe(channel: string): Promise<unknown>
  on(event: 'message', listener: (channel: string, message: string) => void): unknown
}

const CHANNEL = 'sedim:chat'

/**
 * For several servers. Needs two connections, because one that subscribes cannot publish.
 * Every server gets each event once and passes it to its own people. One message to a group of 50
 * would otherwise be 50 messages through Redis.
 * shortcut: all servers read all events, split into channels by conversation at many thousand a second
 */
export class RedisBus implements Bus {
  private local = new MemoryBus()
  private ready: Promise<unknown> | undefined

  constructor(
    private publisher: RedisLike,
    private subscriber: RedisLike,
  ) {
    subscriber.on('message', (channel, text) => {
      if (channel !== CHANNEL) return
      const { userIds, event } = JSON.parse(text) as { userIds: string[]; event: ChatEvent }
      void this.local.publish(userIds, reviveDates(event))
    })
  }

  async publish(userIds: string[], event: ChatEvent): Promise<void> {
    try {
      await this.publisher.publish(CHANNEL, JSON.stringify({ userIds, event }))
    } catch (err) {
      // the message is stored already, so sending must not fail because of this
      console.error('[sedim/chat] Redis publish failed, delivering on this server only:', err)
      await this.local.publish(userIds, event)
    }
  }

  async subscribe(userId: string, listener: Listener): Promise<() => void> {
    // the client subscribes again by itself after a lost connection. Only a first failure is tried again here
    this.ready ??= this.subscriber.subscribe(CHANNEL).catch(err => {
      this.ready = undefined
      throw err
    })
    await this.ready
    return this.local.subscribe(userId, listener)
  }
}

function reviveDates(event: ChatEvent): ChatEvent {
  if (!('message' in event)) return event
  const { createdAt, editedAt, deletedAt } = event.message
  const date = (value: Date | null) => value && new Date(value)
  return { ...event, message: { ...event.message, createdAt: new Date(createdAt), editedAt: date(editedAt), deletedAt: date(deletedAt) } }
}
// #endif
