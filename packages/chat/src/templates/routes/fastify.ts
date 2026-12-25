// src/sedim/chat/index.ts
// Register it in your app:  app.register(chatPlugin, { prefix: '/chat' })

import type { FastifyInstance } from 'fastify'
import { chatHandler } from './config.js'
import { handleNodeRequest } from './node.js'

export async function chatPlugin(app: FastifyInstance): Promise<void> {
  // files are read by chat itself
  if (app.hasContentTypeParser('application/octet-stream')) app.removeContentTypeParser('application/octet-stream')
  app.addContentTypeParser('application/octet-stream', (_request, _payload, done) => done(null))
  app.route({
    method: ['GET', 'POST', 'PATCH', 'DELETE'],
    url: '/*',
    handler: async (request, reply) => {
      reply.hijack()
      // keep what other plugins set, such as CORS headers
      for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) reply.raw.setHeader(name, value)
      try {
        await handleNodeRequest(chatHandler, Object.assign(request.raw, { body: request.body }), reply.raw)
      } catch (err) {
        console.error('[sedim/chat]', err)
        reply.raw.destroy()
      }
    },
  })
}
