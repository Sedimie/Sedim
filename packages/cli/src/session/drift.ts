import type { DetectedContext } from '../planning/types'

export function stackOf(ctx: DetectedContext): Record<string, string> {
  return {
    framework: ctx.framework.value,
    ORM: ctx.orm.value,
    database: ctx.db.value,
    language: ctx.language.value,
  }
}

// Lists what changed since the plan was made, such as "framework: express, now hono".
export function findDrift(
  saved: Record<string, string> | undefined,
  now: DetectedContext,
): string[] {
  const current = stackOf(now)
  return Object.entries(saved ?? {})
    .filter(([key, value]) => current[key] !== value)
    .map(([key, value]) => `${key}: ${value}, now ${current[key]}`)
}
