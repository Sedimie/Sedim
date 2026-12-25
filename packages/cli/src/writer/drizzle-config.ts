import path from 'node:path'
import { d1Of, findD1 } from '../detector/detect-d1'
import type { DetectedContext } from '../planning/types'
import { exists, readText, writeText } from '../shared/fs'

const DIALECTS: Record<string, string> = {
  postgres: 'postgresql',
  mysql: 'mysql',
  sqlite: 'sqlite',
}

/** Makes drizzle-kit see a stamped schema. Returns what it did, for the report, or null if nothing was needed. */
export async function addToDrizzleConfig(
  ctx: DetectedContext,
  schemaPath: string,
): Promise<string | null> {
  const src = ctx.structure.srcDir ?? 'src'
  for (const ext of ['ts', 'mts', 'js', 'mjs', 'cjs']) {
    const name = `drizzle.config.${ext}`
    const file = path.join(ctx.projectRoot, name)
    if (!(await exists(file))) continue

    const text = await readText(file)
    const covered = [schemaPath, `${src}/sedim/*`, `${src}/**/`].some(p => text.includes(p))
    if (covered) return null
    const one = /(\bschema:\s*)(['"`][^'"`]+['"`])/
    const added = one.test(text)
      ? text.replace(one, `$1[$2, './${schemaPath}']`)
      : text.replace(/(\bschema:\s*\[)/, `$1'./${schemaPath}', `)
    if (text === added) return `Add ./${schemaPath} to the schema in ${name}`
    await writeText(file, added)
    return `${name} now includes ${schemaPath}`
  }

  // wrangler runs the migrations of D1, from the folder it knows
  const connection = d1Of(ctx) ? `out: './${findD1(ctx.projectRoot)?.migrations}'` : "dbCredentials: { url: process.env['DATABASE_URL']! }"
  const dialect = DIALECTS[ctx.db.value]
  if (!dialect) return `Add ./${schemaPath} to your drizzle-kit config`
  await writeText(
    path.join(ctx.projectRoot, 'drizzle.config.ts'),
    `import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: '${dialect}',
  // your own tables too: put them in any schema.ts
  schema: './${src}/**/schema.ts',
  ${connection},
})
`,
  )
  return `drizzle.config.ts written. It covers every schema.ts in ${src}`
}
