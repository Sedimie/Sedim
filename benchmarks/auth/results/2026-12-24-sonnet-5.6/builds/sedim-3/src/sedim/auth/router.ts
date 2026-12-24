// src/sedim/auth/router.ts (re-exported from src/sedim/auth/index.ts)
// ── Express auth routers ──────────────────────────────────────
//   app.use('/auth', authRouter)
//   app.use('/invites', invitesRouter)

import { createExpressAuthRouter, createInvitesRouter } from './adapters/framework/express'
import { authConfig } from './config'

export const authRouter = createExpressAuthRouter(authConfig)
export const invitesRouter = createInvitesRouter(authConfig)
