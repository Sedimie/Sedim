import path from 'node:path'
import { findD1 } from './detect-d1'
import type { DBType, Detected } from '../planning/types'
import { exists, readJSON, readText } from '../shared/fs'
import { prismaFiles } from '../writer/own-tables'

type PkgJSON = {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function hasDep(pkg: PkgJSON, name: string): boolean {
  return !!(pkg.dependencies?.[name] || pkg.devDependencies?.[name])
}

// parses a DATABASE_URL prefix to a DBType
function dbTypeFromURL(url: string): DBType | null {
  if (url.startsWith('postgres://') || url.startsWith('postgresql://')) return 'postgres'
  if (url.startsWith('mysql://')) return 'mysql'
  if (/^(file:|sqlite:\/\/|libsql:\/\/)/.test(url)) return 'sqlite'
  if (url.startsWith('mongodb://') || url.startsWith('mongodb+srv://')) return 'mongodb'
  return null
}

export async function detectDB(projectRoot: string): Promise<Detected<DBType>> {
  const evidence: string[] = []
  const binding = findD1(projectRoot)
  const d1 = binding && ({ value: 'sqlite', confidence: 'high', evidence: [`D1 database "${binding.binding}" in ${binding.file}`] } satisfies Detected<DBType>)

  // deps are the most reliable — driver packages are explicit choices
  try {
    const pkg = await readJSON<PkgJSON>(path.join(projectRoot, 'package.json'))

    const postgresDrivers = [
      'pg',
      'postgres',
      '@neondatabase/serverless',
      '@vercel/postgres',
      'pg-native',
    ]
    const mysqlDrivers = ['mysql2', '@planetscale/database']
    const sqliteDrivers = ['better-sqlite3', '@libsql/client', 'bun:sqlite']
    const mongoDrivers = ['mongodb', 'mongoose']

    for (const dep of postgresDrivers) {
      if (hasDep(pkg, dep)) {
        evidence.push(`"${dep}" in dependencies`)
        return { value: 'postgres', confidence: 'high', evidence }
      }
    }
    for (const dep of mysqlDrivers) {
      if (hasDep(pkg, dep)) {
        evidence.push(`"${dep}" in dependencies`)
        return { value: 'mysql', confidence: 'high', evidence }
      }
    }
    // before the drivers, which such projects have for local tools
    if (d1) return d1
    for (const dep of sqliteDrivers) {
      if (hasDep(pkg, dep)) {
        evidence.push(`"${dep}" in dependencies`)
        return { value: 'sqlite', confidence: 'high', evidence }
      }
    }
    for (const dep of mongoDrivers) {
      if (hasDep(pkg, dep)) {
        evidence.push(`"${dep}" in dependencies`)
        return { value: 'mongodb', confidence: 'high', evidence }
      }
    }
  } catch {
    /* no package.json */
  }

  if (d1) return d1

  // drizzle.config.ts dialect field — read as text, regex is enough
  const drizzleConfigs = ['drizzle.config.ts', 'drizzle.config.js']
  for (const file of drizzleConfigs) {
    const filePath = path.join(projectRoot, file)
    if (await exists(filePath)) {
      try {
        const content = await readText(filePath)
        if (
          content.includes("dialect: 'postgresql'") ||
          content.includes('dialect: "postgresql"')
        ) {
          evidence.push(`dialect: postgresql in ${file}`)
          return { value: 'postgres', confidence: 'high', evidence }
        }
        if (content.includes("dialect: 'mysql'") || content.includes('dialect: "mysql"')) {
          evidence.push(`dialect: mysql in ${file}`)
          return { value: 'mysql', confidence: 'high', evidence }
        }
        if (/dialect: ['"](sqlite|turso)['"]/.test(content)) {
          evidence.push(content.includes('turso') ? `Turso in ${file} needs @libsql/client` : `dialect: sqlite in ${file}`)
          return { value: 'sqlite', confidence: 'high', evidence }
        }
      } catch {
        /* unreadable */
      }
    }
  }

  for (const file of (await prismaFiles(projectRoot))?.files ?? []) {
    const [, provider] = (await readText(path.join(projectRoot, file))).match(/^\s*datasource\s+\w+\s*{[^}]*?^\s*provider\s*=\s*"(\w+)"/m) ?? []
    const value = ({ postgresql: 'postgres', postgres: 'postgres', mysql: 'mysql', sqlite: 'sqlite', mongodb: 'mongodb' } as const)[provider ?? '']
    if (value) return { value, confidence: 'high', evidence: [`provider = "${provider}" in ${file}`] }
  }

  // .env / .env.local DATABASE_URL parsing — weakest signal
  const envFiles = ['.env', '.env.local', '.env.development']
  for (const file of envFiles) {
    const filePath = path.join(projectRoot, file)
    if (await exists(filePath)) {
      try {
        const content = await readText(filePath)
        const match = content.match(/^\s*(?:export\s+)?DATABASE_URL\s*=\s*["']?([^\s"']+)/m)
        if (match?.[1]) {
          const dbType = dbTypeFromURL(match[1])
          if (dbType) {
            evidence.push(match[1].startsWith('libsql:') ? `Turso address in ${file} needs @libsql/client` : `DATABASE_URL prefix in ${file}`)
            return { value: dbType, confidence: 'medium', evidence }
          }
        }
      } catch {
        /* unreadable */
      }
    }
  }

  evidence.push('no database signals found')
  return { value: 'unknown', confidence: 'low', evidence }
}
