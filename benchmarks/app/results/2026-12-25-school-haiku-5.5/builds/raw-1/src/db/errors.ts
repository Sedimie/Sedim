/** True when a database error (possibly wrapped by Drizzle) is a UNIQUE constraint failure. */
export function isUniqueViolation(err: unknown): boolean {
  let current: unknown = err
  for (let depth = 0; current && depth < 5; depth++) {
    const e = current as { code?: unknown; message?: unknown; cause?: unknown }
    if (typeof e.code === 'string' && e.code.startsWith('SQLITE_CONSTRAINT') && e.code.includes('UNIQUE')) return true
    if (typeof e.message === 'string' && e.message.includes('UNIQUE constraint failed')) return true
    current = e.cause
  }
  return false
}
