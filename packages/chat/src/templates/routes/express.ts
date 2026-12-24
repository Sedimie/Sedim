// src/sedim/chat/index.ts
// Mount it in your app:  app.use('/chat', chatRouter)

import type { Request, Response } from 'express'
import { chatHandler } from './config.js'
import { handleNodeRequest } from './node.js'

export const chatRouter = (req: Request, res: Response): void => {
  handleNodeRequest(chatHandler, req, res).catch(err => {
    console.error('[sedim/chat]', err)
    res.destroy()
  })
}
