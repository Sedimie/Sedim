import path from 'node:path'
import type { ProjectStructure } from '../planning/types'
import { exists, readText } from '../shared/fs'

export async function detectStructure(projectRoot: string): Promise<ProjectStructure> {
  const srcDir = await resolveSrcDir(projectRoot)
  const routeEntrypoints = await resolveRouteEntrypoints(projectRoot, srcDir)
  const middlewareCandidates = await resolveMiddlewareCandidates(projectRoot, srcDir)

  const dbFile = await findDbFile(projectRoot, srcDir ?? 'src')

  return { srcDir, routeEntrypoints, middlewareCandidates, ...(dbFile && { dbFile }) }
}

async function resolveSrcDir(projectRoot: string): Promise<string | null> {
  // src/ is the most common convention
  if (await exists(path.join(projectRoot, 'src'))) return 'src'
  // Next.js app router without src/ — app/ at root
  if (await exists(path.join(projectRoot, 'app'))) return '.'
  return null
}

async function resolveRouteEntrypoints(
  projectRoot: string,
  srcDir: string | null,
): Promise<string[]> {
  const candidates = [
    'src/app', // Next.js app router with src/
    'app', // Next.js app router without src/
    'src/pages', // Next.js pages router with src/
    'pages', // Next.js pages router without src/
    'src/routes', // SvelteKit / custom Express route dirs
    'src/api', // standalone API dirs
  ]

  const found: string[] = []
  for (const candidate of candidates) {
    if (await exists(path.join(projectRoot, candidate))) {
      found.push(candidate)
    }
  }
  return found
}

async function resolveMiddlewareCandidates(
  projectRoot: string,
  srcDir: string | null,
): Promise<string[]> {
  const candidates = [
    'src/middleware.ts',
    'src/middleware.js',
    'middleware.ts', // Next.js middleware at root
    'middleware.js',
    'src/app.ts', // Express app entry
    'src/app.js',
    'src/server.ts',
    'src/server.js',
    'src/index.ts',
    'src/index.js',
  ]

  const found: string[] = []
  for (const candidate of candidates) {
    if (await exists(path.join(projectRoot, candidate))) {
      found.push(candidate)
    }
  }
  return found
}

const DB_PLACES = ['db/index', 'db/client', 'db', 'lib/db/index', 'lib/db', 'server/db/index', 'server/db']

async function findDbFile(projectRoot: string, src: string): Promise<string | undefined> {
  for (const place of DB_PLACES) {
    const file = `${src}/${place}.ts`
    if (!(await exists(path.join(projectRoot, file)))) continue
    if (/export (const db\b|\{[^}]*\bdb\b)/.test(await readText(path.join(projectRoot, file)))) return file
  }
}
