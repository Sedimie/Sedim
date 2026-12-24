import type { Response } from 'express'

/** Open server-sent-event streams, per user. One user may have several (tabs, devices). */
const streams = new Map<number, Set<Response>>()

export function subscribe(userId: number, res: Response): void {
  let set = streams.get(userId)
  if (!set) {
    set = new Set()
    streams.set(userId, set)
  }
  set.add(res)
}

export function unsubscribe(userId: number, res: Response): void {
  const set = streams.get(userId)
  if (!set) return
  set.delete(res)
  if (set.size === 0) streams.delete(userId)
}

export function publish(userIds: number[], event: object): void {
  const data = `data: ${JSON.stringify(event)}\n\n`
  for (const id of new Set(userIds)) {
    for (const res of streams.get(id) ?? []) res.write(data)
  }
}
