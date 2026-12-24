// src/sedim/chat/bus.ts
// Carries events to the open browser tabs of a user. The database stays the source of truth:
// a lost event shows up as a gap in the message numbers, and the browser loads what is missing.

import type { ChatEvent } from './types'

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

