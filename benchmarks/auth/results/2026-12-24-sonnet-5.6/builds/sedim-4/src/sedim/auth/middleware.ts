import { createSessionMiddleware, requireAuth } from './adapters/framework/express'
import { authConfig } from './config'

export const sessionMiddleware = createSessionMiddleware(authConfig)
export { requireAuth }
