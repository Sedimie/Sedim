import { describe, expect, it } from 'vitest'
import type { DetectedContext } from '../src/planning/types'
import { findDrift, stackOf } from '../src/session/drift'

const ctx = (framework: string) =>
  ({
    framework: { value: framework },
    orm: { value: 'drizzle' },
    db: { value: 'postgres' },
    language: { value: 'typescript' },
  }) as unknown as DetectedContext

describe('findDrift', () => {
  it('names a changed framework', () => {
    expect(findDrift(stackOf(ctx('express')), ctx('hono'))).toEqual(['framework: express, now hono'])
  })

  it('finds nothing for the same stack or a session saved by an older version', () => {
    expect(findDrift(stackOf(ctx('express')), ctx('express'))).toEqual([])
    expect(findDrift(undefined, ctx('express'))).toEqual([])
  })
})
