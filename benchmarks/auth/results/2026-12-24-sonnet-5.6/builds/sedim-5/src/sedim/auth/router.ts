// src/sedim/auth/router.ts (re-exported from src/sedim/auth/index.ts)
// ── Express auth router ───────────────────────────────────────
// Mount this in your Express app:
//   app.use('/auth', authRouter)

import { createExpressAuthRouter } from './adapters/framework/express'
import { authConfig } from './config'
import { env } from '../../env'

export const authRouter = createExpressAuthRouter(authConfig, env)
