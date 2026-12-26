// src/sedim/payments/index.ts
// Import `payments` from here:  if ((await payments.planOf(userId)) === 'pro') ...

// #if express
import type { Request, Response } from 'express'
import { paymentsHandler } from './config.js'
import { handleNodeRequest } from './node.js'
// #endif
// #if fastify
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { paymentsHandler } from './config.js'
import { handleNodeRequest } from './node.js'
// #endif
// #if hono
import { Hono } from 'hono'
import { paymentsHandler } from './config.js'
// #endif

export { payments } from './config.js'
// #if express

/**
 * Mount it in your app:            app.use('/payments', paymentsRouter)
 * and once BEFORE express.json():  app.use('/payments/webhook', paymentsRouter)
 * Stripe signs the exact bytes, and a body parser does not keep them.
 */
export const paymentsRouter = (req: Request, res: Response): void => {
  handleNodeRequest(paymentsHandler, req, res).catch(err => {
    console.error('[sedim/payments]', err)
    res.destroy()
  })
}
// #endif
// #if hono

/** Mount it in your app:  app.route('/payments', paymentsRoutes) */
export const paymentsRoutes = new Hono().all('/*', c => paymentsHandler(c.req.raw))
// #endif
// #if fastify

/** Register it in your app:  app.register(paymentsPlugin, { prefix: '/payments' }) */
export async function paymentsPlugin(app: FastifyInstance): Promise<void> {
  // Stripe signs the exact bytes, so payments read the JSON of their own routes themselves
  if (app.hasContentTypeParser('application/json')) app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', (_request, _payload, done) => done(null))
  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.hijack()
    // keep what other plugins set, such as CORS headers
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) reply.raw.setHeader(name, value)
    try {
      await handleNodeRequest(paymentsHandler, request.raw, reply.raw)
    } catch (err) {
      console.error('[sedim/payments]', err)
      reply.raw.destroy()
    }
  }
  for (const url of ['/', '/*']) app.route({ method: ['GET', 'POST'], url, handler })
}
// #endif
