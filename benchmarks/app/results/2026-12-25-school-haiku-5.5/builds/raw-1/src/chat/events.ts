import type { Response } from 'express'

/** One open server-sent events stream. */
export type Subscriber = { userId: number; sessionId: string; res: Response }

const subscribers = new Set<Subscriber>()

export function subscribe(sub: Subscriber): () => void {
  subscribers.add(sub)
  return () => subscribers.delete(sub)
}

/** Sends an event to every open stream of one user. */
export function sendTo(userId: number, event: Record<string, unknown>): void {
  const line = `data: ${JSON.stringify(event)}\n\n`
  for (const sub of subscribers) {
    if (sub.userId === userId) sub.res.write(line)
  }
}

export function closeStreamsWhere(predicate: (sub: Subscriber) => boolean): void {
  for (const sub of subscribers) {
    if (predicate(sub)) {
      subscribers.delete(sub)
      sub.res.end()
    }
  }
}

// Keeps idle streams open through proxies.
setInterval(() => {
  for (const sub of subscribers) sub.res.write(': ping\n\n')
}, 25_000).unref()
