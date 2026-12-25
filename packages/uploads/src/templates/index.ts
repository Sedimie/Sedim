// src/sedim/uploads/index.ts
// Import `uploads` from here:  const file = await uploads.own(userId, id)

// #if express
import type { Request, Response } from 'express'
import { uploadsHandler } from './config.js'
import { handleNodeRequest } from './node.js'
// #endif
// #if fastify
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { uploadsHandler } from './config.js'
import { handleNodeRequest } from './node.js'
// #endif
// #if hono
import { Hono } from 'hono'
import { uploadsHandler } from './config.js'
// #endif

export { uploads } from './config.js'
// #if express

/** Mount it in your app:  app.use('/uploads', uploadsRouter) */
export const uploadsRouter = (req: Request, res: Response): void => {
  handleNodeRequest(uploadsHandler, req, res).catch(err => {
    console.error('[sedim/uploads]', err)
    res.destroy()
  })
}
// #endif
// #if hono

/** Mount it in your app:  app.route('/uploads', uploadsRoutes) */
export const uploadsRoutes = new Hono().all('/*', c => uploadsHandler(c.req.raw))
// #endif
// #if fastify

/** Register it in your app:  app.register(uploadsPlugin, { prefix: '/uploads' }) */
export async function uploadsPlugin(app: FastifyInstance): Promise<void> {
  // files are read by uploads itself
  if (app.hasContentTypeParser('application/octet-stream')) app.removeContentTypeParser('application/octet-stream')
  app.addContentTypeParser('application/octet-stream', (_request, _payload, done) => done(null))
  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    reply.hijack()
    // keep what other plugins set, such as CORS headers
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) reply.raw.setHeader(name, value)
    try {
      await handleNodeRequest(uploadsHandler, Object.assign(request.raw, { body: request.body }), reply.raw)
    } catch (err) {
      console.error('[sedim/uploads]', err)
      reply.raw.destroy()
    }
  }
  for (const url of ['/', '/*']) app.route({ method: ['DELETE', 'GET', 'POST', 'PUT'], url, handler })
}
// #endif
