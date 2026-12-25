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
  const orm = ctx.orm.value
  const mount = MOUNT[framework]

  const problems = [
    !ctx.supports?.includes('feature-blocks') && 'Chat needs a newer Sedim: npm install -g @sedim/cli@latest',
    !existsSync(path.join(ctx.projectRoot, src, 'sedim/auth/config.ts')) && 'Chat uses Sedim auth for its users. Run `sedim add auth` first.',
    ctx.language.value === 'javascript' && 'JavaScript projects are not supported yet. Chat needs TypeScript.',
    framework !== 'nextjs' && !mount && 'Chat works with Next.js, Express, Hono and Fastify.',
    orm !== 'drizzle' && orm !== 'prisma' && 'Chat needs Drizzle or Prisma.',
    orm === 'drizzle' && ctx.db.value === 'mysql' && 'Chat with Drizzle needs Postgres or SQLite. MySQL works with Prisma.',
  ].filter(problem => typeof problem === 'string')

  const file = (templateKey: string, outputPath: string, overwriteStrategy: 'skip' | 'ask' = 'skip'): TemplateConfig => ({
    templateKey: `chat/${templateKey}`,
    outputPath: () => outputPath,
    overwriteStrategy,
  })

  const hasPeople = existsSync(path.join(ctx.projectRoot, src, 'sedim/people.ts'))
  const templates = [
    ...(hasPeople ? [file('templates/check', `${dir}/check.ts`)] : []),
    ...['types', 'bus', 'files', 'service', 'handler'].map(name => file(name, `${dir}/${name}.ts`)),
    file(`db-${orm}`, `${dir}/db.ts`),
    orm === 'prisma' ? file('schema.prisma', `${dir}/schema.prisma`) : file(ctx.db.value === 'sqlite' ? 'schema' : 'schema-pg', `${dir}/schema.ts`),
    file(`templates/adapter/${orm}`, `${src}/sedim/chat-adapter.ts`, 'ask'),
    file('templates/config', `${dir}/config.ts`, 'ask'),
    file('templates/rules', `${dir}/rules.ts`, 'ask'),
    file('templates/AGENTS.md', `${dir}/AGENTS.md`),
  ]
  if (framework === 'express' || framework === 'fastify') templates.push(file('node', `${dir}/node.ts`))
  if (framework === 'nextjs') {
    templates.push(
      file('templates/routes/nextjs', `${src}/app/api/chat/[...all]/route.ts`, 'ask'),
      file('templates/page.tsx', `${src}/app/chat/page.tsx`, 'ask'),
    )
  } else {
    templates.push(file(`templates/routes/${framework}`, `${dir}/index.ts`))
  }

  const uiDir = framework === 'nextjs' ? `${dir}/ui` : ctx.frontend?.framework === 'react' ? `${ctx.frontend.absPath}/src/sedim/chat` : null
  if (uiDir) {
    templates.push(
      file('ui/chat-client', `${uiDir}/chat-client.ts`),
      file('ui/use-chat', `${uiDir}/use-chat.ts`),
      file('ui/Chat', `${uiDir}/Chat.tsx`),
    )
    if (features.includes('styled')) templates.push(file('ui/chat.css', `${uiDir}/chat.css`))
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
    dependencies: features.includes('redis') ? ['ioredis'] : [],
    devDependencies: [],
    envVars: features.includes('redis')
      ? [{ key: 'REDIS_URL', description: 'Redis that carries messages between your servers', example: 'redis://localhost:6379', required: true }]
      : [],
    schemaTables: ['chat_conversations', 'chat_members', 'chat_messages', 'chat_reactions', 'chat_files', 'chat_blocks'],
    peerContracts: [{ module: 'auth', provides: ['users', 'sessions'], required: true }],
    ...(problems.length > 0 && { _unsupportedReasons: problems }),
  }
}
