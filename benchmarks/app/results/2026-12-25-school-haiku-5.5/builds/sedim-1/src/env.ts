// Defaults for settings that are not required. Imported first by server.ts, so they are set
// before the Sedim modules read the environment. Required settings (AUTH_SECRET, DATABASE_URL,
// TEACHER_CODE) have no default on purpose.
process.env['APP_URL'] ??= `http://localhost:${process.env['PORT'] ?? '3000'}`
