// src/instrumentation.ts
// Next.js calls this once when the server starts.

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') (await import('./sedim/jobs')).jobs.start()
}
