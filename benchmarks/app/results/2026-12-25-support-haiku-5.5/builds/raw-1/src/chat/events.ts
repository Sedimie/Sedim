import type { Response } from 'express'

// Open server-sent event streams, per user. One process, so in memory is enough.
const streams = new Map<string, Set<Response>>()

export function subscribe(userId: string, res: Response): () => void {
  const set = streams.get(userId) ?? new Set<Response>()
  streams.set(userId, set)
  set.add(res)
  return () => {
    set.delete(res)
    if (set.size === 0 && streams.get(userId) === set) streams.delete(userId)
  }
}

export function publish(userId: string, event: object): void {
  const set = streams.get(userId)
  if (!set) return
  const data = `data: ${JSON.stringify(event)}\n\n`
  for (const res of set) res.write(data)
}
