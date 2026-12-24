function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Environment variable ${name} is required`)
  return value
}

const port = Number(process.env['PORT'] || 3000)

export const config = {
  port,
  databaseUrl: required('DATABASE_URL'),
  authSecret: required('AUTH_SECRET'),
  teacherCode: required('TEACHER_CODE'),
  blockedWords: (process.env['BLOCKED_WORDS'] ?? '').split(',').map(w => w.trim()).filter(Boolean),
  /** Base of links in emails. Never taken from request headers, which the caller controls. */
  appUrl: (process.env['APP_URL'] || `http://localhost:${port}`).replace(/\/+$/, ''),
}
