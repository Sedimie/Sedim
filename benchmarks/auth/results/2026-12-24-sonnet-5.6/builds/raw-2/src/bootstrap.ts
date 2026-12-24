import { and, eq, isNull, ne } from 'drizzle-orm'
import { config } from './config'
import { sha256 } from './crypto'
import { db } from './db/index'
import { invites } from './db/schema'

/** Makes BOOTSTRAP_INVITE exist. A used code stays used; a replaced or removed one stops working. */
export async function seedBootstrapInvite(): Promise<void> {
  const codeHash = config.bootstrapInvite ? sha256(config.bootstrapInvite) : null
  await db
    .delete(invites)
    .where(
      and(eq(invites.bootstrap, true), isNull(invites.usedBy), codeHash ? ne(invites.codeHash, codeHash) : undefined),
    )
  if (codeHash) {
    await db.insert(invites).values({ codeHash, bootstrap: true, createdAt: Date.now() }).onConflictDoNothing()
  }
}
