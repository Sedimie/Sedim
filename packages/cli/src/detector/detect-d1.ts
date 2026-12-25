import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { DetectedContext } from '../planning/types'

/** The D1 database in the wrangler config, by the name the code knows it by. */
export function findD1(projectRoot: string): { binding: string; file: string } | null {
  for (const file of ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml']) {
    if (!existsSync(path.join(projectRoot, file))) continue
    const text = readFileSync(path.join(projectRoot, file), 'utf8').replace(/^\s*(\/\/|#).*$/gm, '')
    const binding = text.match(/\bd1_databases\b[\s\S]*?\bbinding"?\s*[=:]\s*["'](\w+)["']/)?.[1]
    if (binding) return { binding, file }
  }
  return null
}

/** The name of the D1 binding, if that is the database of the project. */
export const d1Of = (ctx: DetectedContext) => ctx.db.evidence?.join().match(/^D1 database "(\w+)"/)?.[1]
