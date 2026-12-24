import type { NextFunction, Request, Response } from 'express'

/** clientId: 1 to 64 letters and digits, chosen by the client. */
const CLIENT_ID = /^[A-Za-z0-9]{1,64}$/

/** Refuses a message whose clientId is not 1 to 64 letters and digits. Mounted before the chat routes. */
export function clientIdGuard(req: Request, res: Response, next: NextFunction) {
  if (req.method === 'POST' && /^\/conversations\/[^/]+\/messages$/.test(req.path)) {
    const clientId = req.body?.clientId
    if (clientId !== undefined && (typeof clientId !== 'string' || !CLIENT_ID.test(clientId))) {
      return res.status(400).json({ error: 'client-id-invalid' })
    }
  }
  next()
}
