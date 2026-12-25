import path from 'node:path'
import type { SchemaSignals } from '../planning/types'
import { exists, readJSON, readText } from '../shared/fs'

type PkgJSON = {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function hasDep(pkg: PkgJSON, name: string): boolean {
  return !!(pkg.dependencies?.[name] || pkg.devDependencies?.[name])
}

const KNOWN_AUTH_PACKAGES = [
  'next-auth',
  '@auth/core',
  '@auth/drizzle-adapter',
  '@auth/prisma-adapter',
  'lucia',
  'better-auth',
  'passport',
  'passport-local',
  'clerk',
  '@clerk/nextjs',
  '@clerk/clerk-sdk-node',
  'jose',
  'jsonwebtoken',
]

const AUTH_COLUMN_SIGNALS = [
  'password',
  'password_hash',
  'hashed_password',
  'email_verified',
  'emailVerified',
  'verification_token',
  'reset_token',
  'session_token',
  'access_token',
  'refresh_token',
]

const AUTH_FILE_CANDIDATES = [
  'src/lib/auth.ts',
  'src/lib/auth.js',
  'src/auth.ts',
  'src/auth.js',
  'auth.config.ts',
  'auth.config.js',
  'src/server/auth.ts',
  'src/server/auth.js',
  'src/app/api/auth/[...nextauth]/route.ts',
  'src/pages/api/auth/[...nextauth].ts',
]

const SCHEMA_FILE_CANDIDATES = [
  'src/db/schema.ts',
  'src/db/schema.js',
  'src/lib/db/schema.ts',
  'src/schema.ts',
  'prisma/schema.prisma',
]
// ── Main export ───────────────────────────────────────────────

export async function detectAuthSignals(projectRoot: string): Promise<SchemaSignals> {
  const signals: string[] = []
  let existingAuthDetected = false
  const tables: string[] = []
  let probableUserTable: string | null = null

  // check known auth packages
  try {
    const pkg = await readJSON<PkgJSON>(path.join(projectRoot, 'package.json'))
    for (const authPkg of KNOWN_AUTH_PACKAGES) {
      if (hasDep(pkg, authPkg)) {
        signals.push(`"${authPkg}" found in dependencies`)
        existingAuthDetected = true
      }
    }
  } catch {
    /* no package.json */
  }

  // check for auth setup files
  for (const file of AUTH_FILE_CANDIDATES) {
    if (await exists(path.join(projectRoot, file))) {
      signals.push(`auth file found: ${file}`)
      existingAuthDetected = true
    }
  }

  // scan schema files
  for (const schemaFile of SCHEMA_FILE_CANDIDATES) {
    const filePath = path.join(projectRoot, schemaFile)
    if (!(await exists(filePath))) continue

    try {
      const content = await readText(filePath)
      const isPrisma = schemaFile.endsWith('.prisma')

      // extract table/model names
      const found = isPrisma
        ? [...content.matchAll(/^model (\w+)\s*\{/gm)].map(m => m[1] ?? '')
        : [
            ...content.matchAll(
              /export const (\w+)\s*=\s*(?:pgTable|mysqlTable|sqliteTable)\s*\(/g,
            ),
          ].map(m => m[1] ?? '')

      tables.push(...found.filter(Boolean))

      // check auth column signals
      for (const col of AUTH_COLUMN_SIGNALS) {
        if (content.includes(col)) {
          signals.push(`"${col}" column found in ${schemaFile}`)
          existingAuthDetected = true
        }
      }

      // find probable user table
      if (!probableUserTable) {
        const userTableNames = ['users', 'user', 'accounts', 'members']
        for (const name of userTableNames) {
          const match = found.find(t => t.toLowerCase() === name)
          if (match) {
            probableUserTable = match
            break
          }
        }
      }
    } catch {
      /* unreadable */
    }
  }

  return {
    tables,
    probableUserTable,
    authSignals: signals,
    existingAuthDetected,
  }
}
