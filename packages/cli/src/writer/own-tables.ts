import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { d1Of } from '../detector/detect-d1'
import type { ConflictAction, DetectedContext, FileToCreate, InstallPlan } from '../planning/types'
import { exists, readJSON, readText, writeText } from '../shared/fs'
import { addToDrizzleConfig } from './drizzle-config'
import { basePath } from './stamped'

// Projects have tables of their own. Two definitions of one table make drizzle-kit drop columns, so Sedim
// uses the project's users table and adds what it lacks. Any other table with the same name stops the install.

const conflict = (file: string, description: string): ConflictAction => ({
  file,
  level: 'full',
  description,
  resolution: 'pending-user-choice',
})

type Found = Pick<InstallPlan, 'ownUsers'> & { conflicts: ConflictAction[] }

/** Compares the tables of a module with those of the project. Changes the stamped schema if they share users. */
export async function fitTables(ctx: DetectedContext, files: FileToCreate[]): Promise<Found> {
  const prisma = files.find(f => f.path.endsWith('/schema.prisma'))
  if (prisma) return { conflicts: await prismaConflicts(ctx.projectRoot, prisma) }
  const drizzle = files.find(f => f.path.endsWith('/schema.ts'))
  return drizzle && ctx.orm.value === 'drizzle' ? fitDrizzle(ctx, drizzle) : { conflicts: [] }
}

/** Makes the tables known to the migration tool. Returns what it did, for the report. */
export async function finishTables(ctx: DetectedContext, plan: InstallPlan): Promise<string[]> {
  const notes: string[] = []
  const root = ctx.projectRoot
  const prisma = plan.filesToCreate.find(f => f.path.endsWith('/schema.prisma'))
  // the user may have edited it, and then their version counts
  if (prisma) notes.push(...(await addToPrisma(root, await readText(path.join(root, prisma.path)))))
  const drizzle = plan.filesToCreate.find(f => f.path.endsWith('/schema.ts'))
  if (drizzle && ctx.orm.value === 'drizzle') {
    if (plan.ownUsers) notes.push(...(await addColumns(root, plan.ownUsers)))
    const note = await addToDrizzleConfig(ctx, drizzle.path)
    if (note) notes.push(note)
  }
  return notes
}

/** Sedim never touches the database itself. */
export const migrationNote = (ctx: DetectedContext) =>
  d1Of(ctx)
    ? `The tables changed. Update your database: npx drizzle-kit generate, then npx wrangler d1 migrations apply ${d1Of(ctx)} --local, and with --remote before you deploy`
    : ctx.orm.value === 'prisma'
    ? 'The tables changed. Update your database: npx prisma migrate dev'
    : `The tables changed. Update your database: npx drizzle-kit push, or generate and migrate if you keep migrations${ctx.db.value === 'sqlite' ? '. Read what push shows you before you agree, and do not use --force on real data: on SQLite it can empty a table to change it' : ''}`

// ── Drizzle ───────────────────────────────────────────────────

const TABLE = /export const (\w+)\s*=\s*(?:pg|mysql|sqlite)Table\(\s*['"`]([^'"`]+)['"`]/g
const SKIP = new Set(['node_modules', 'dist', 'build', 'sedim'])

async function* sourceFiles(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name) && !entry.name.startsWith('.')) yield* sourceFiles(full)
    } else if (/\.(ts|mts|js|mjs)$/.test(entry.name)) yield full
  }
}

async function openTable(content: string, variable: string) {
  const { Project, SyntaxKind } = await import('ts-morph')
  const source = new Project({ useInMemoryFileSystem: true }).createSourceFile('schema.ts', content)
  const call = source.getVariableDeclaration(variable)?.getInitializerIfKind(SyntaxKind.CallExpression)
  const object = call?.getArguments()[1]?.asKind(SyntaxKind.ObjectLiteralExpression)
  if (!object) return null
  const columns = object.getProperties().flatMap(p => {
    const property = p.asKind(SyntaxKind.PropertyAssignment)
    if (!property) return []
    const code = property.getInitializerOrThrow().getText()
    const name = property.getName()
    return [{ name, code, sqlName: code.match(/^\w+\(\s*['"`]([^'"`]+)/)?.[1] ?? name }]
  })
  return { source, object, columns }
}

async function fitDrizzle(ctx: DetectedContext, schema: FileToCreate): Promise<Found> {
  const wanted = new Map([...schema.content!.matchAll(TABLE)].map(m => [m[2]!, m[1]!]))
  const conflicts: ConflictAction[] = []
  let ownUsers: InstallPlan['ownUsers']
  const src = ctx.structure.srcDir ?? 'src'

  for await (const full of sourceFiles(path.join(ctx.projectRoot, src))) {
    const content = await readText(full)
    const file = path.relative(ctx.projectRoot, full).replaceAll('\\', '/')
    for (const [, variable, sqlName] of content.matchAll(TABLE)) {
      if (!wanted.has(sqlName!)) continue
      const where = `table "${sqlName}" in ${file}`
      if (sqlName !== 'users') {
        conflicts.push(conflict(where, 'Sedim needs a table with this name for itself. Rename yours, or Sedim would change it.'))
        continue
      }
      const theirs = await openTable(content, variable!)
      const ours = await openTable(schema.content!, wanted.get('users')!)
      if (!theirs || !ours) {
        conflicts.push(conflict(where, 'Sedim cannot read this table. Write its columns as a plain object: table(name, { ... }).'))
        continue
      }
      const id = theirs.columns.find(c => c.name === 'id')
      if (!id || !/^(text|varchar|uuid)\(/.test(id.code)) {
        conflicts.push(conflict(where, 'Sedim makes ids like "3f2b...". It needs a column `id` of type text, varchar or uuid.'))
        continue
      }
      const renamed = theirs.columns.filter(t => ours.columns.some(o => o.sqlName === t.sqlName && o.name !== t.name))
      if (renamed.length > 0) {
        const names = renamed.map(t => `${t.name} to ${ours.columns.find(o => o.sqlName === t.sqlName)!.name}`)
        conflicts.push(conflict(where, `Rename the property ${names.join(', ')}. The column in the database keeps its name.`))
        continue
      }
      if (!theirs.columns.some(c => c.name === 'email')) {
        conflicts.push(conflict(where, "Add a column first: email: text('email').notNull().unique()"))
        continue
      }
      const missing = ours.columns.filter(o => !theirs.columns.some(t => t.name === o.name))
      const required = theirs.columns.filter(
        t => /\.notNull\(/.test(t.code) && !/\.(\$?default|\$defaultFn|defaultNow|defaultRandom)\w*\(/.test(t.code) && !ours.columns.some(o => o.name === t.name),
      )
      const isUuid = id.code.startsWith('uuid(')
      ownUsers = {
        file,
        variable: variable!,
        // on SQLite, drizzle-kit push empties the table to add a NOT NULL column, even one with a default
        // and MySQL has no value for the rows that are there if there is no default
        columns: missing.map(c => {
          const nullable = ctx.db.value === 'sqlite' || (ctx.db.value === 'mysql' && !c.code.includes('.default'))
          return { name: c.name, code: nullable ? c.code.replace('.notNull()', '') : c.code }
        }),
        required: required.map(c => c.name),
      }
      const from = path.posix.relative(path.posix.dirname(schema.path), file).replace(/\.\w+$/, '')
      const statement = ours.object.getFirstAncestorOrThrow(node => node.getKindName() === 'VariableStatement')
      statement.replaceWithText(`// your own table: Sedim adds its columns there\nimport { ${variable === 'users' ? 'users' : `${variable} as users`} } from '${from}'\n\nexport { users }`)
      let text = ours.source.getFullText()
      if (isUuid) text = text.replaceAll("text('user_id')", "uuid('user_id')").replace('import { pgTable,', 'import { pgTable, uuid,')
      schema.content = text
    }
  }
  return { conflicts, ...(ownUsers && { ownUsers }) }
}

async function addColumns(root: string, own: NonNullable<InstallPlan['ownUsers']>): Promise<string[]> {
  const notes = own.required.map(
    name => `${own.file}: signup does not fill in "${name}". Give it a default, or allow null and set it in afterSignup in rules.ts`,
  )
  const file = path.join(root, own.file)
  const table = await openTable(await readText(file), own.variable)
  const columns = own.columns.filter(c => !table?.columns.some(t => t.name === c.name))
  if (!table || columns.length === 0) return notes

  table.object.addPropertyAssignments(columns.map(c => ({ name: c.name, initializer: c.code })))
  const core = table.source.getImportDeclaration(i => /^drizzle-orm\/\w+-core$/.test(i.getModuleSpecifierValue()))
  const known = new Set(core?.getNamedImports().map(i => i.getName()))
  const types = new Set(columns.map(c => c.code.match(/^\w+/)![0]))
  core?.addNamedImports([...types].filter(t => !known.has(t)))
  await writeText(file, table.source.getFullText())
  return [`${own.file}: added ${columns.map(c => c.name).join(', ')} to your users table`, ...notes]
}

// ── Prisma ────────────────────────────────────────────────────

const MODEL = /^model (\w+) \{\r?\n([\s\S]*?)^\}/gm
const models = (schema: string) => new Map([...schema.matchAll(MODEL)].map(m => [m[1]!, m[2]!]))

/** The project's schema files. `add` takes the models that are new. */
export async function prismaFiles(root: string): Promise<{ files: string[]; add: string } | null> {
  const pkg = await readJSON<{ prisma?: { schema?: string } }>(path.join(root, 'package.json')).catch(() => null)
  for (const place of [pkg?.prisma?.schema, 'prisma/schema.prisma', 'prisma/schema', 'prisma'].filter(p => p !== undefined)) {
    if (!(await exists(path.join(root, place)))) continue
    if (place.endsWith('.prisma')) return { files: [place], add: place }
    const files = (await readdir(path.join(root, place))).filter(f => f.endsWith('.prisma')).map(f => path.posix.join(place, f))
    if (files.length > 0) return { files, add: path.posix.join(place, 'sedim.prisma') }
  }
  return null
}

async function prismaConflicts(root: string, schema: FileToCreate): Promise<ConflictAction[]> {
  const base = basePath(root, schema.path)
  const stamped = models((await exists(base)) ? await readText(base) : '')
  const wanted = models(schema.content!)
  const conflicts: ConflictAction[] = []
  for (const file of (await prismaFiles(root))?.files ?? []) {
    for (const [name, body] of models(await readText(path.join(root, file)))) {
      if (!wanted.has(name) || stamped.has(name)) continue
      const where = `model ${name} in ${file}`
      if (name !== 'User') conflicts.push(conflict(where, 'Sedim needs a model with this name for itself. Rename yours, or Sedim would change it.'))
      else if (!/^\s*id\s+String\b(?!.*@db\.Uuid)/m.test(body)) conflicts.push(conflict(where, 'Sedim makes ids as text. It needs `id String @id`, without @db.Uuid.'))
    }
  }
  return conflicts
}

/** Adds models and fields that are missing. It never changes or removes a line. */
export async function addToPrisma(root: string, stamped: string): Promise<string[]> {
  const found = await prismaFiles(root)
  if (!found) return ['No Prisma schema found. Copy the models of Sedim from schema.prisma into yours']
  const missing = models(stamped)
  const notes: string[] = []

  for (const file of found.files) {
    const text = await readText(path.join(root, file))
    const next = text.replace(MODEL, (whole: string, name: string, body: string) => {
      const wanted = missing.get(name)
      if (wanted === undefined) return whole
      missing.delete(name)
      const lines = (block: string) => block.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('//'))
      const key = (line: string) => (line.trim().startsWith('@@') ? line.replace(/\s/g, '') : line.trim().split(/\s/)[0]!)
      const has = new Set(lines(body).map(key))
      const added = lines(wanted).filter(l => !has.has(key(l)))
      if (added.length === 0) return whole
      notes.push(`${file}: added ${added.map(l => l.trim().split(/\s/)[0]).join(', ')} to ${name}`)
      return `model ${name} {\n${body.trimEnd()}\n${added.join('\n')}\n}`
    })
    if (next !== text) await writeText(path.join(root, file), next)
  }

  if (missing.size > 0) {
    const file = path.join(root, found.add)
    const text = (await exists(file)) ? `${(await readText(file)).trimEnd()}\n\n` : ''
    const added = [...missing].map(([name, body]) => `model ${name} {\n${body}}\n`)
    await writeText(file, text + added.join('\n'))
    notes.push(`${found.add}: added ${[...missing.keys()].join(', ')}`)
  }
  return notes
}
