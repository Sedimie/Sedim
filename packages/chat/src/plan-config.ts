import { existsSync } from 'node:fs'
import path from 'node:path'
import type { DetectedContext, InjectionVariant, PlanConfig, TemplateConfig } from '@sedim/core'

const MOUNT: Record<string, { name: string; route: string; anchor: string }> = {
  express: { name: 'chatRouter', route: `app.use('/chat', chatRouter)`, anchor: 'app.listen' },
  fastify: { name: 'chatPlugin', route: `app.register(chatPlugin, { prefix: '/chat' })`, anchor: 'app.listen' },
  hono: { name: 'chatRoutes', route: `app.route('/chat', chatRoutes)`, anchor: 'export default' },
}

export function createChatPlanConfig(ctx: DetectedContext, features: string[]): PlanConfig {
  const src = ctx.structure.srcDir ?? 'src'
  const dir = `${src}/sedim/chat`
  const framework = ctx.framework.value
  const isMongo = ctx.db.value === 'mongodb' && ctx.orm.value === 'none'
  const orm = isMongo ? 'mongodb' : ctx.orm.value
  const mount = MOUNT[framework]

  const push = features.includes('push')
  const themed = features.includes('themed')
  const ownUsers = features.includes('own-users')
  const react = ctx.frontend?.framework === 'react' ? ctx.frontend.absPath : null
  // files are written relative to the project, and the frontend can be next to it
  const frontend = react && path.relative(ctx.projectRoot, react).replaceAll('\\', '/')
  const tokens = framework === 'nextjs' ? path.join(ctx.projectRoot, src, 'sedim/auth/ui/tokens.css') : `${react}/src/sedim/auth/tokens.css`

  const problems = [
    themed && !existsSync(tokens) && 'A themed chat takes its look from themed auth. Run `sedim add auth --with themed` first, or choose styled.',
    !ctx.supports?.includes('feature-blocks') && 'Chat needs a newer Sedim: npm install -g @sedim/cli@latest',
    !ownUsers && !existsSync(path.join(ctx.projectRoot, src, 'sedim/auth/config.ts')) && 'Run `sedim add auth` first, or use the login you have: `sedim add chat --with own-users`.',
    ownUsers && push && 'Notifications need Sedim auth, because they stop when a session ends.',
    ctx.db.evidence.join().startsWith('D1 database') && 'Chat does not run on Cloudflare Workers yet: it keeps connections open and stores files. It works on a server, also with Turso.',
    ctx.language.value === 'javascript' && 'JavaScript projects are not supported yet. Chat needs TypeScript.',
    framework !== 'nextjs' && !mount && 'Chat works with Next.js, Express, Hono and Fastify.',
    orm !== 'drizzle' && orm !== 'prisma' && !isMongo && 'Chat needs Drizzle or Prisma, or MongoDB.',
    orm === 'drizzle' && ctx.db.value === 'mongodb' && "Found both Drizzle and MongoDB. Say which database Drizzle uses in sedim.config.ts: overrides: { db: 'postgres' }",
    orm === 'prisma' && ctx.db.value === 'mongodb' && 'With MongoDB, Sedim uses the mongodb driver, not Prisma.',
    orm === 'drizzle' && ctx.db.evidence.join().includes('@planetscale/database') && 'The driver @planetscale/database is not supported. PlanetScale also works with mysql2, so install that instead.',
  ].filter(problem => typeof problem === 'string')

  const file = (templateKey: string, outputPath: string, overwriteStrategy: 'skip' | 'ask' = 'skip'): TemplateConfig => ({
    templateKey: `chat/${templateKey}`,
    outputPath: () => outputPath,
    overwriteStrategy,
  })

  const hasPeople = !ownUsers && existsSync(path.join(ctx.projectRoot, src, 'sedim/people.ts'))
  const templates = [
    ...(hasPeople ? [file('templates/check', `${dir}/check.ts`)] : []),
    ...['types', 'bus', 'files', 'service', 'handler'].map(name => file(name, `${dir}/${name}.ts`)),
    file(`db-${orm}`, `${dir}/db.ts`),
    ...(isMongo ? [] : [orm === 'prisma' ? file('schema.prisma', `${dir}/schema.prisma`) : file({ sqlite: 'schema', mysql: 'schema-mysql' }[ctx.db.value as string] ?? 'schema-pg', `${dir}/schema.ts`)]),
    file(`templates/adapter/${orm}`, `${src}/sedim/chat-adapter.ts`, 'ask'),
    file('templates/config', `${dir}/config.ts`, 'ask'),
    // only notifications that can push take over those of chat
    { ...file('templates/links', `${dir}/links.ts`), links: [['notifications', 'notifications/push.ts'], ['uploads', 'uploads/s3.ts']].flatMap(([name, sign]) => (existsSync(path.join(ctx.projectRoot, src, 'sedim', sign!)) ? [name!] : [])) },
    file('templates/rules', `${dir}/rules.ts`, 'ask'),
    file('templates/AGENTS.md', `${dir}/AGENTS.md`),
  ]
  if (ownUsers) {
    templates.push(
      file('templates/users', `${src}/sedim/chat-users.ts`, 'ask'),
      ...['rate-limit', 'rate-limit-store'].map(
        (name): TemplateConfig => ({ templateKey: `auth/core/${name}`, outputPath: () => `${dir}/${name}.ts`, overwriteStrategy: 'skip' }),
      ),
    )
    // auth brings these, so without auth chat has to
    const dbFile = `${src}/db/index.ts`
    if (isMongo) templates.push({ templateKey: 'auth/templates/db/mongo', outputPath: () => `${src}/sedim/mongo.ts`, overwriteStrategy: 'skip' })
    else if (orm === 'prisma') templates.push({ templateKey: 'auth/templates/db/prisma-client', outputPath: () => `${src}/lib/prisma.ts`, overwriteStrategy: 'skip' })
    else if ((ctx.structure.dbFile ?? dbFile) === dbFile) templates.push({ templateKey: 'auth/db/client', outputPath: () => dbFile, overwriteStrategy: 'skip' })
  }
  if (push) templates.push(file('push', `${dir}/push.ts`))
  if (framework === 'express' || framework === 'fastify') templates.push(file('node', `${dir}/node.ts`))
  if (framework === 'nextjs') {
    templates.push(
      file('templates/routes/nextjs', `${src}/app/api/chat/[...all]/route.ts`, 'ask'),
      file('templates/page.tsx', `${src}/app/chat/page.tsx`, 'ask'),
    )
  } else {
    templates.push(file(`templates/routes/${framework}`, `${dir}/index.ts`))
  }

  const uiDir = framework === 'nextjs' ? `${dir}/ui` : frontend ? `${frontend}/src/sedim/chat` : null
  if (uiDir) {
    templates.push(
      file('ui/chat-client', `${uiDir}/chat-client.ts`),
      file('ui/use-chat', `${uiDir}/use-chat.ts`),
      file('ui/Chat', `${uiDir}/Chat.tsx`),
    )
    if (features.includes('styled') || themed) templates.push(file('ui/chat.css', `${uiDir}/chat.css`))
    if (themed) templates.push(file('ui/chat-theme.css', `${uiDir}/chat-theme.css`))
    if (push) {
      const root = framework === 'nextjs' ? '' : `${frontend}/`
      // the module notifications brings the same worker, because a browser has one for the whole site
      templates.push(file('ui/PushButton', `${uiDir}/PushButton.tsx`), file('ui/push-client', `${uiDir}/push-client.ts`), file('ui/push-sw.js', `${root}public/push-sw.js`))
    }
  }

  const entry = (c: DetectedContext) => c.codeArchitecture.appEntrypoint?.file ?? null
  const inject = (type: 'import' | 'route', variant: InjectionVariant) => ({ type, target: entry, variants: { [framework]: variant } })

  return {
    moduleName: 'chat',
    version: '0.1.0',
    templates,
    injections: mount
      ? [
          inject('import', { payload: `import { ${mount.name} } from './sedim/chat'`, anchor: 'import', position: 'after' }),
          inject('route', { payload: mount.route, anchor: mount.anchor, position: 'before' }),
        ]
      : [],
    dependencies: [...(isMongo ? ['mongodb'] : []), ...(ownUsers && orm === 'drizzle' && ctx.db.evidence.join().includes('needs @libsql/client') ? ['@libsql/client'] : []), ...(features.includes('redis') ? ['ioredis'] : []), ...(push ? ['web-push@3'] : [])],
    devDependencies: push ? ['@types/web-push@3'] : [],
    envVars: [
      ...(ownUsers ? [{ key: 'DATABASE_URL', description: 'Database connection string.', example: 'postgresql://user:password@localhost:5432/mydb', required: true }] : []),
      ...(features.includes('redis')
        ? [{ key: 'REDIS_URL', description: 'Redis that carries messages between your servers', example: 'redis://localhost:6379', required: true }]
        : []),
    ],
    schemaTables: ['chat_conversations', 'chat_members', 'chat_messages', 'chat_reactions', 'chat_files', 'chat_blocks', ...(push ? ['chat_push_devices'] : [])],
    peerContracts: ownUsers ? [] : [{ module: 'auth', provides: ['users', 'sessions'], required: true }],
    ...(problems.length > 0 && { _unsupportedReasons: problems }),
  }
}
