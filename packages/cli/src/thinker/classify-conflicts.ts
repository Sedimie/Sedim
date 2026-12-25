import path from 'node:path'
import type { ConflictAction, ConflictLevel, DetectedContext } from '../planning/types'
import { exists } from '../shared/fs'

export interface ConflictResult {
  level: ConflictLevel
  actions: ConflictAction[]
}

export async function classifyConflicts(
  projectRoot: string,
  ctx: DetectedContext,
  filesToCreate: string[],
  schemaTables: string[],
): Promise<ConflictResult> {
  const actions: ConflictAction[] = []

  // files the module wants to create that already exist
  for (const file of filesToCreate) {
    if (await exists(path.join(projectRoot, file))) {
      actions.push({
        file,
        level: 'partial',
        description: 'File already exists and would be overwritten',
        resolution: 'pending-user-choice',
      })
    }
  }

  // another auth library only matters to a module that brings its own users
  if (ctx.conflicts.existingAuthDetected && schemaTables.includes('users')) {
    for (const signal of ctx.conflicts.signals) {
      actions.push({
        file: 'existing auth',
        level: 'partial',
        description: signal,
        resolution: 'pending-user-choice',
      })
    }
  }

  const hasFullConflict =
    actions.some(a => a.level === 'full') ||
    (ctx.conflicts.existingAuthDetected && actions.length > 1)

  const level: ConflictLevel = hasFullConflict ? 'full' : actions.length > 0 ? 'partial' : 'none'

  return { level, actions }
}
