// src/app/api/jobs/run/route.ts
// Runs the jobs that are due. Let a timer call it every minute, see src/sedim/jobs/AGENTS.md.

import { createHash, timingSafeEqual } from 'node:crypto'
import { jobs } from '@/sedim/jobs'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const hash = (text: string) => createHash('sha256').update(text).digest()

export async function GET(request: Request): Promise<Response> {
  const secret = process.env['CRON_SECRET']
  if (!secret) return Response.json({ error: 'Set CRON_SECRET' }, { status: 500 })
  if (!timingSafeEqual(hash(request.headers.get('authorization') ?? ''), hash(`Bearer ${secret}`))) return Response.json({ error: 'unauthorized' }, { status: 401 })
  await jobs.runDue()
  return Response.json({ ok: true })
}
