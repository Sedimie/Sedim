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

// ── User table analysis ───────────────────────────────────────

export interface UserTableAnalysis {
  /** missing = no users table found, compatible = has all needed columns,
   *  needs-migration = missing some addable columns, incompatible = structurally wrong */
  status: 'missing' | 'compatible' | 'needs-migration' | 'incompatible'
  existingColumns: string[]
  missingColumns: string[]
  /** Ready-to-run ALTER TABLE statements when status is needs-migration */
  alterStatements: string[]
  incompatibleReason?: string
}

interface DrizzleTable {
  dialect: 'pg' | 'mysql' | 'sqlite'
  sqlName: string
  columns: string[]
}

function readDrizzleTable(content: string, variable: string): DrizzleTable | null {
  const start = content.match(
    new RegExp(
      `export const ${variable}\\s*=\\s*(pg|mysql|sqlite)Table\\s*\\(\\s*['"\`]([^'"\`]+)['"\`]\\s*,`,
    ),
  )
  if (start?.index === undefined || !start[1] || !start[2]) return null

  // keep only the top level of the columns object, so options like { mode: 'boolean' }
  // neither end the table early nor count as columns
  let depth = 0
  let top = ''
  for (const char of content.slice(start.index + start[0].length)) {
    if (char === '}' || char === ')') depth--
    if (depth === 1) top += char
    if (char === '{' || char === '(') depth++
    if (depth <= 0 && top) break
  }
  return {
    dialect: start[1] as DrizzleTable['dialect'],
    sqlName: start[2],
    columns: [...top.matchAll(/(?:^|[\n,])\s*(\w+)\s*:/g)].map(m => m[1] ?? ''),
  }
}

function extractPrismaColumns(content: string, modelName: string): string[] {
  const modelRegex = new RegExp(`model ${modelName}\\s*\\{([^}]+)\\}`, 's')
  const match = content.match(modelRegex)
  if (!match?.[1]) return []
  return [...match[1].matchAll(/^\s+(\w+)\s+\w/gm)].map(m => m[1] ?? '').filter(Boolean)
}

// Columns the stamped auth code needs besides id and email, as SQL per database.
// SQLite only allows constant defaults here, so existing rows get created_at = 0.
const USER_COLUMNS = {
  email_verified: {
    pg: 'BOOLEAN NOT NULL DEFAULT FALSE',
    mysql: 'BOOLEAN NOT NULL DEFAULT FALSE',
    sqlite: 'INTEGER NOT NULL DEFAULT 0',
  },
  password_hash: { pg: 'TEXT', mysql: 'TEXT', sqlite: 'TEXT' },
  failed_login_attempts: {
    pg: 'INTEGER NOT NULL DEFAULT 0',
    mysql: 'INT NOT NULL DEFAULT 0',
    sqlite: 'INTEGER NOT NULL DEFAULT 0',
  },
  locked_at: { pg: 'TIMESTAMPTZ', mysql: 'DATETIME', sqlite: 'INTEGER' },
  created_at: {
    pg: 'TIMESTAMPTZ NOT NULL DEFAULT NOW()',
    mysql: 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP',
    sqlite: 'INTEGER NOT NULL DEFAULT 0',
  },
}

// Without a table (Prisma) the missing columns are listed, but no SQL is written:
// Prisma makes its own migrations from the schema.
function analyseUserTable(
  existingColumns: string[],
  table?: DrizzleTable | null,
): UserTableAnalysis {
  const existing = existingColumns.map(c => c.toLowerCase().replaceAll('_', ''))

  // must have email — without it the table is unusable for auth
  if (!existing.includes('email')) {
    return {
      status: 'incompatible',
      existingColumns,
      missingColumns: ['email'],
      alterStatements: [],
      incompatibleReason:
        'No "email" column found. Auth requires an email column for user identification.',
    }
  }

  const missing = Object.entries(USER_COLUMNS).filter(
    ([name]) => !existing.includes(name.replaceAll('_', '')),
  )
  const quote = table?.dialect === 'mysql' ? '`' : '"'
  return {
    status: missing.length === 0 ? 'compatible' : 'needs-migration',
    existingColumns,
    missingColumns: missing.map(([name]) => name),
    alterStatements: table
      ? missing.map(
          ([name, type]) =>
            `ALTER TABLE ${quote}${table.sqlName}${quote} ADD COLUMN ${name} ${type[table.dialect]};`,
        )
      : [],
  }
}

// ── Extended return type ──────────────────────────────────────

export interface AuthSignalsResult extends SchemaSignals {
  userTableAnalysis: UserTableAnalysis
}

// ── Main export ───────────────────────────────────────────────

export async function detectAuthSignals(projectRoot: string): Promise<AuthSignalsResult> {
  const signals: string[] = []
  let existingAuthDetected = false
  const tables: string[] = []
  let probableUserTable: string | null = null
  let userTableAnalysis: UserTableAnalysis = {
    status: 'missing',
    existingColumns: [],
    missingColumns: ['email_verified', 'password_hash'],
    alterStatements: [],
  }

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

      // find probable user table and analyse it
      if (!probableUserTable) {
        const userTableNames = ['users', 'user', 'accounts', 'members']
        for (const name of userTableNames) {
          const match = found.find(t => t.toLowerCase() === name)
          if (match) {
            probableUserTable = match
            const table = isPrisma ? null : readDrizzleTable(content, match)
            userTableAnalysis = analyseUserTable(
              isPrisma ? extractPrismaColumns(content, match) : (table?.columns ?? []),
              table,
            )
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
    userTableAnalysis,
  }
}
