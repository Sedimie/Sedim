import { existsSync } from 'node:fs'
import path from 'node:path'
import type { DetectedContext, InjectionVariant, PlanConfig, TemplateConfig } from '@sedim/core'

const MOUNT: Record<string, { name: string; route: string; anchor: string }> = {
  express: { name: 'uploadsRouter', route: `app.use('/uploads', uploadsRouter)`, anchor: 'app.listen' },
  fastify: { name: 'uploadsPlugin', route: `app.register(uploadsPlugin, { prefix: '/uploads' })`, anchor: 'app.listen' },
  hono: { name: 'uploadsRoutes', route: `app.route('/uploads', uploadsRoutes)`, anchor: 'export default' },
}

export function createUploadsPlanConfig(ctx: DetectedContext, features: string[]): PlanConfig {
  const src = ctx.structure.srcDir ?? 'src'
  const dir = `${src}/sedim/uploads`
  const framework = ctx.framework.value
  const isMongo = ctx.db.value === 'mongodb' && ctx.orm.value === 'none'
  const orm = isMongo ? 'mongodb' : ctx.orm.value
  const mount = MOUNT[framework]
  const installed = (file: string) => existsSync(path.join(ctx.projectRoot, src, 'sedim', file))

  const s3 = features.includes('s3')
  const ownUsers = features.includes('own-users')
  const react = ctx.frontend?.framework === 'react' ? ctx.frontend.absPath : null
  // files are written relative to the project, and the frontend can be next to it
  const frontend = react && path.relative(ctx.projectRoot, react).replaceAll('\\', '/')

  const problems = [
    !ctx.supports?.includes('feature-blocks') && 'Uploads need a newer Sedim: npm install -g @sedim/cli@latest',
    !ownUsers && !installed('auth/config.ts') && 'Run `sedim add auth` first, or use the login you have: `sedim add uploads --with own-users`.',
    ctx.db.evidence.join().startsWith('D1 database') && 'Uploads do not run on Cloudflare Workers yet. They work on a server, also with Turso.',
    ctx.language.value === 'javascript' && 'JavaScript projects are not supported yet. Uploads need TypeScript.',
    framework !== 'nextjs' && !mount && 'Uploads work with Next.js, Express, Hono and Fastify.',
    orm !== 'drizzle' && orm !== 'prisma' && !isMongo && 'Uploads need Drizzle or Prisma, or MongoDB.',
    orm === 'drizzle' && ctx.db.value === 'mongodb' && "Found both Drizzle and MongoDB. Say which database Drizzle uses in sedim.config.ts: overrides: { db: 'postgres' }",
    orm === 'prisma' && ctx.db.value === 'mongodb' && 'With MongoDB, Sedim uses the mongodb driver, not Prisma.',
    orm === 'drizzle' && ctx.db.evidence.join().includes('@planetscale/database') && 'The driver @planetscale/database is not supported. PlanetScale also works with mysql2, so install that instead.',
  ].filter(problem => typeof problem === 'string')

  const file = (templateKey: string, outputPath: string, overwriteStrategy: 'skip' | 'ask' = 'skip'): TemplateConfig => ({
    templateKey: /^(auth|chat)\//.test(templateKey) ? templateKey : `uploads/${templateKey}`,
    outputPath: () => outputPath,
    overwriteStrategy,
  })

  const templates = [
    ...['types', 'service', 'handler', ...(s3 ? ['s3'] : [])].map(name => file(name, `${dir}/${name}.ts`)),
    // chat has the same file
    file('chat/files', `${dir}/files.ts`),
    file(`db-${orm}`, `${dir}/db.ts`),
    ...(isMongo ? [] : [orm === 'prisma' ? file('schema.prisma', `${dir}/schema.prisma`) : file({ sqlite: 'schema', mysql: 'schema-mysql' }[ctx.db.value as string] ?? 'schema-pg', `${dir}/schema.ts`)]),
    file(`templates/adapter/${orm}`, `${src}/sedim/uploads-adapter.ts`, 'ask'),
    file('templates/config', `${dir}/config.ts`, 'ask'),
    file('templates/kinds', `${dir}/kinds.ts`, 'ask'),
    file('templates/index', `${dir}/index.ts`),
    // an auth from an older CLI has no testing.ts
    { ...file('templates/check', `${dir}/check.ts`), links: !ownUsers && installed('testing.ts') ? ['testing'] : [] },
    file('templates/AGENTS.md', `${dir}/AGENTS.md`),
  ]
  if (ownUsers) {
    templates.push(file('templates/users', `${src}/sedim/upload-users.ts`, 'ask'))
    // auth brings these, so without auth uploads have to
    const dbFile = `${src}/db/index.ts`
    if (isMongo) templates.push(file('auth/templates/db/mongo', `${src}/sedim/mongo.ts`))
    else if (orm === 'prisma') templates.push(file('auth/templates/db/prisma-client', `${src}/lib/prisma.ts`))
    else if ((ctx.structure.dbFile ?? dbFile) === dbFile) templates.push(file('auth/db/client', dbFile))
  }
  if (framework === 'express' || framework === 'fastify') templates.push(file('chat/node', `${dir}/node.ts`))
  if (framework === 'nextjs') {
    templates.push(
      file('templates/routes/nextjs', `${src}/app/api/uploads/[[...all]]/route.ts`, 'ask'),
      file('templates/page.tsx', `${src}/app/uploads/page.tsx`, 'ask'),
    )
  }

  const uiDir = framework === 'nextjs' ? `${dir}/ui` : frontend ? `${frontend}/src/sedim/uploads` : null
  if (uiDir) {
    templates.push(
      file('ui/uploads-client', `${uiDir}/uploads-client.ts`),
      file('ui/use-uploads', `${uiDir}/use-uploads.ts`),
      file('ui/Uploads', `${uiDir}/Uploads.tsx`),
    )
    if (features.includes('styled')) templates.push(file('ui/uploads.css', `${uiDir}/uploads.css`))
  }

  const entry = (c: DetectedContext) => c.codeArchitecture.appEntrypoint?.file ?? null
  const inject = (type: 'import' | 'route', variant: InjectionVariant) => ({ type, target: entry, variants: { [framework]: variant } })

  return {
    moduleName: 'uploads',
    version: '0.1.0',
    templates,
    injections: mount
      ? [
          inject('import', { payload: `import { ${mount.name} } from './sedim/uploads'`, anchor: 'import', position: 'after' }),
          inject('route', { payload: mount.route, anchor: mount.anchor, position: 'before' }),
        ]
      : [],
    dependencies: [...(isMongo ? ['mongodb'] : []), ...(ownUsers && orm === 'drizzle' && ctx.db.evidence.join().includes('needs @libsql/client') ? ['@libsql/client'] : []), ...(s3 ? ['aws4fetch@1'] : [])],
    devDependencies: [],
    envVars: [
      ...(ownUsers ? [{ key: 'DATABASE_URL', description: 'Database connection string.', example: 'postgresql://user:password@localhost:5432/mydb', required: true }] : []),
      ...(s3
        ? [
            { key: 'S3_BUCKET_URL', description: 'Address of the bucket, with its name.', example: 'https://my-bucket.s3.eu-central-1.amazonaws.com', required: true },
            { key: 'S3_KEY', description: 'Access key id for that bucket only.', example: 'AKIA...', required: true },
            { key: 'S3_SECRET', description: 'Its secret access key.', example: '...', required: true },
          ]
        : []),
    ],
    schemaTables: ['upload_files'],
    peerContracts: ownUsers ? [] : [{ module: 'auth', provides: ['users', 'sessions'], required: true }],
    ...(problems.length > 0 && { _unsupportedReasons: problems }),
  }
}
