import { createExpressAuthRouter, createExpressInviteRouter, createCsrfGuard } from './adapters/framework/express'
import { hashInvite } from './adapters/framework/operations'
import { authConfig } from './config'

export const csrfGuard = createCsrfGuard(authConfig)
export const authRouter = createExpressAuthRouter(authConfig)
export const inviteRouter = createExpressInviteRouter(authConfig)

/** Run once before serving requests. */
export async function initAuth(): Promise<void> {
  const code = authConfig.bootstrapInvite
  await authConfig.db.setBootstrapInvite(code ? hashInvite(code) : null)
}
