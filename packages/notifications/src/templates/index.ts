// src/sedim/notifications/index.ts
// Import `notifications` from here:  await notifications.send('comment', { to: userId, title: 'Ann answered you' })

// #if express
import type { Request, Response } from 'express'
import { notificationsHandler } from './config.js'
import { handleNodeRequest } from './node.js'
// #endif
// #if fastify
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { notificationsHandler } from './config.js'
import { handleNodeRequest } from './node.js'
// #endif
// #if hono
import { Hono } from 'hono'
import { notificationsHandler } from './config.js'
// #endif

export { notifications } from './config.js'
// #if express

/** Mount it in your app:  app.use('/notifications', notificationsRouter) */
export const notificationsRouter = (req: Request, res: Response): void => {
  handleNodeRequest(notificationsHandler, req, res).catch(err => {
    console.error('[sedim/notifications]', err)
    res.destroy()
  })
}
// #endif
// #if hono

/** Mount it in your app:  app.route('/notifications', notificationsRoutes) */
export const notificationsRoutes = new Hono().all('/*', c => notificationsHandler(c.req.raw))
// #endif
// #if fastify

/** Register it in your app:  app.register(notificationsPlugin, { prefix: '/notifications' }) */
export async function notificationsPlugin(app: FastifyInstance): Promise<void> {
  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.hijack()
    // keep what other plugins set, such as CORS headers
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) reply.raw.setHeader(name, value)
    try {
      await handleNodeRequest(notificationsHandler, Object.assign(request.raw, { body: request.body }), reply.raw)
    } catch (err) {
      console.error('[sedim/notifications]', err)
      reply.raw.destroy()
    }
  }
  for (const url of ['/', '/*']) app.route({ method: ['GET', 'POST'], url, handler })
}
// #endif
