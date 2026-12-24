// src/sedim/chat/index.ts
// Mount it in your app:  app.route('/chat', chatRoutes)

import { Hono } from 'hono'
import { chatHandler } from './config.js'

export const chatRoutes = new Hono().all('/*', c => chatHandler(c.req.raw))
