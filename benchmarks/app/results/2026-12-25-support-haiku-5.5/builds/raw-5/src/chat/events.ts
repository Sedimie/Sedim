import type { Response } from 'express'

interface Connection {
  sessionId: string
  res: Response
  heartbeat: NodeJS.Timeout
}

const byUser = new Map<number, Set<Connection>>()

/** Opens a server-sent event stream for a user. */
export function subscribe(userId: number, sessionId: string, res: Response): void {
  res.status(200)
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()
  res.write(': connected\n\n')

  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000)
  const conn: Connection = { sessionId, res, heartbeat }

  let set = byUser.get(userId)
  if (!set) {
    set = new Set()
    byUser.set(userId, set)
  }
  const bucket = set
  bucket.add(conn)

  res.on('close', () => {
    clearInterval(heartbeat)
    bucket.delete(conn)
    if (bucket.size === 0 && byUser.get(userId) === bucket) byUser.delete(userId)
  })
}

/** Sends an event to every open stream of the given users. */
export function publish(userIds: number[], event: Record<string, unknown>): void {
  const payload = `data: ${JSON.stringify(event)}\n\n`
  for (const userId of new Set(userIds)) {
    for (const conn of byUser.get(userId) ?? []) conn.res.write(payload)
  }
}

/** Ends every stream opened with a session, e.g. after logout or revocation. */
export function closeSession(sessionId: string): void {
  for (const [userId, set] of byUser) {
    for (const conn of set) {
      if (conn.sessionId !== sessionId) continue
      clearInterval(conn.heartbeat)
      set.delete(conn)
      conn.res.end()
    }
    if (set.size === 0) byUser.delete(userId)
  }
}
