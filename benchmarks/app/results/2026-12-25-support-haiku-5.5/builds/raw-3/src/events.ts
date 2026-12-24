import type { Response } from 'express'

// Open server-sent-event streams, per user.
const streams = new Map<string, Set<Response>>()

export function subscribe(userId: string, res: Response): void {
  let set = streams.get(userId)
  if (!set) {
    set = new Set()
    streams.set(userId, set)
  }
  set.add(res)
}

export function unsubscribe(userId: string, res: Response): void {
  const set = streams.get(userId)
  if (!set) return
  set.delete(res)
  if (set.size === 0) streams.delete(userId)
}

export function publish(userIds: string[], event: Record<string, unknown>): void {
  const data = `data: ${JSON.stringify(event)}\n\n`
  for (const userId of new Set(userIds)) {
    for (const res of streams.get(userId) ?? []) res.write(data)
  }
}
