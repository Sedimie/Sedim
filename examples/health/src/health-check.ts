// src/sedim/health/health-check.ts
import type { Request, Response } from 'express'

export function healthHandler(_req: Request, res: Response): void {
  res.json({ status: 'ok', uptime: process.uptime() })
}
