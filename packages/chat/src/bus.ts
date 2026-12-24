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
  unsubscribe(channel: string): Promise<unknown>
  on(event: 'message', listener: (channel: string, message: string) => void): unknown
}

const PREFIX = 'sedim:chat:'

/** For several servers. Needs two connections, because one that subscribes cannot publish. */
export class RedisBus implements Bus {
  private local = new MemoryBus()
  private channels = new Map<string, { listeners: number; ready: Promise<unknown> }>()

  constructor(
    private publisher: RedisLike,
    private subscriber: RedisLike,
  ) {
    subscriber.on('message', (channel, text) => {
      if (!channel.startsWith(PREFIX)) return
      void this.local.publish([channel.slice(PREFIX.length)], reviveDates(JSON.parse(text) as ChatEvent))
    })
  }

  async publish(userIds: string[], event: ChatEvent): Promise<void> {
    const text = JSON.stringify(event)
    try {
      await Promise.all(userIds.map(id => this.publisher.publish(PREFIX + id, text)))
    } catch (err) {
      // the message is stored already, so sending must not fail because of this
      console.error('[sedim/chat] Redis publish failed, delivering on this server only:', err)
      await this.local.publish(userIds, event)
    }
  }

  async subscribe(userId: string, listener: Listener): Promise<() => void> {
    const stop = await this.local.subscribe(userId, listener)
    const channel = this.channels.get(userId) ?? { listeners: 0, ready: this.subscriber.subscribe(PREFIX + userId) }
    this.channels.set(userId, channel)
    channel.listeners++
    let stopped = false
    const unsubscribe = () => {
      if (stopped) return
      stopped = true
      stop()
      if (--channel.listeners > 0) return
      this.channels.delete(userId)
      this.subscriber.unsubscribe(PREFIX + userId).catch(() => {})
    }
    try {
      await channel.ready
    } catch (err) {
      unsubscribe()
      throw err
    }
    return unsubscribe
  }
}

function reviveDates(event: ChatEvent): ChatEvent {
  if (!('message' in event)) return event
  const { createdAt, editedAt, deletedAt } = event.message
  const date = (value: Date | null) => value && new Date(value)
  return { ...event, message: { ...event.message, createdAt: new Date(createdAt), editedAt: date(editedAt), deletedAt: date(deletedAt) } }
}
// #endif
