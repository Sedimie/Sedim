import { existsSync } from 'node:fs'
import path from 'node:path'
import type { DetectedContext, InjectionVariant, PlanConfig, TemplateConfig } from '@sedim/core'

const MOUNT: Record<string, { name: string; route: string; anchor: string }> = {
  express: { name: 'notificationsRouter', route: `app.use('/notifications', notificationsRouter)`, anchor: 'app.listen' },
  fastify: { name: 'notificationsPlugin', route: `app.register(notificationsPlugin, { prefix: '/notifications' })`, anchor: 'app.listen' },
  hono: { name: 'notificationsRoutes', route: `app.route('/notifications', notificationsRoutes)`, anchor: 'export default' },
}

export function createNotificationsPlanConfig(ctx: DetectedContext, features: string[]): PlanConfig {
  const src = ctx.structure.srcDir ?? 'src'
  const dir = `${src}/sedim/notifications`
  const framework = ctx.framework.value
  const isMongo = ctx.db.value === 'mongodb' && ctx.orm.value === 'none'
  const orm = isMongo ? 'mongodb' : ctx.orm.value
  const mount = MOUNT[framework]
  const installed = (file: string) => existsSync(path.join(ctx.projectRoot, src, 'sedim', file))

  const push = features.includes('push')
  const email = features.includes('email')
  const ownUsers = features.includes('own-users')
  const react = ctx.frontend?.framework === 'react' ? ctx.frontend.absPath : null
  // files are written relative to the project, and the frontend can be next to it
  const frontend = react && path.relative(ctx.projectRoot, react).replaceAll('\\', '/')

  const problems = [
    !ctx.supports?.includes('feature-blocks') && 'Notifications need a newer Sedim: npm install -g @sedim/cli@latest',
    !ownUsers && !installed('auth/config.ts') && 'Run `sedim add auth` first, or use the login you have: `sedim add notifications --with own-users`.',
    ctx.db.evidence.join().startsWith('D1 database') && 'Notifications do not run on Cloudflare Workers yet. They work on a server, also with Turso.',
    ctx.language.value === 'javascript' && 'JavaScript projects are not supported yet. Notifications need TypeScript.',
    framework !== 'nextjs' && !mount && 'Notifications work with Next.js, Express, Hono and Fastify.',
    orm !== 'drizzle' && orm !== 'prisma' && !isMongo && 'Notifications need Drizzle or Prisma, or MongoDB.',
    orm === 'drizzle' && ctx.db.value === 'mongodb' && "Found both Drizzle and MongoDB. Say which database Drizzle uses in sedim.config.ts: overrides: { db: 'postgres' }",
    orm === 'prisma' && ctx.db.value === 'mongodb' && 'With MongoDB, Sedim uses the mongodb driver, not Prisma.',
    orm === 'drizzle' && ctx.db.evidence.join().includes('@planetscale/database') && 'The driver @planetscale/database is not supported. PlanetScale also works with mysql2, so install that instead.',
  ].filter(problem => typeof problem === 'string')

  const file = (templateKey: string, outputPath: string, overwriteStrategy: 'skip' | 'ask' = 'skip'): TemplateConfig => ({
    templateKey: /^(auth|chat)\//.test(templateKey) ? templateKey : `notifications/${templateKey}`,
    outputPath: () => outputPath,
    overwriteStrategy,
  })

  const jobs = (email || push) && installed('jobs/links.ts')
  const links = [...(email || push ? [jobs ? 'jobs' : 'alone'] : []), ...(push && installed('chat/links.ts') ? ['chat'] : []), ...(installed('payments/links.ts') ? ['payments'] : [])]
  const templates = [
    ...['types', 'service', 'handler'].map(name => file(name, `${dir}/${name}.ts`)),
    file(`db-${orm}`, `${dir}/db.ts`),
    ...(isMongo ? [] : [orm === 'prisma' ? file('schema.prisma', `${dir}/schema.prisma`) : file({ sqlite: 'schema', mysql: 'schema-mysql' }[ctx.db.value as string] ?? 'schema-pg', `${dir}/schema.ts`)]),
    file(`templates/adapter/${orm}`, `${src}/sedim/notifications-adapter.ts`, 'ask'),
    file('templates/config', `${dir}/config.ts`, 'ask'),
    file('templates/kinds', `${dir}/kinds.ts`, 'ask'),
    file('templates/index', `${dir}/index.ts`),
    { ...file('templates/links', `${dir}/links.ts`), links },
    ...(jobs ? [{ ...file('templates/jobs', `${dir}/jobs.ts`), links }] : []),
    // an auth from an older CLI has no testing.ts
    { ...file('templates/check', `${dir}/check.ts`), links: !ownUsers && installed('testing.ts') ? ['testing'] : [] },
    file('templates/AGENTS.md', `${dir}/AGENTS.md`),
  ]
  if (email) templates.push(file('email', `${dir}/email.ts`, 'ask'))
  // chat has the same file, for when it is there without notifications
  if (push) templates.push(file('chat/push', `${dir}/push.ts`))
  if (ownUsers) {
    templates.push(file('templates/users', `${src}/sedim/notification-users.ts`, 'ask'))
    // auth brings these, so without auth notifications have to
    const dbFile = `${src}/db/index.ts`
    if (isMongo) templates.push(file('auth/templates/db/mongo', `${src}/sedim/mongo.ts`))
    else if (orm === 'prisma') templates.push(file('auth/templates/db/prisma-client', `${src}/lib/prisma.ts`))
    else if ((ctx.structure.dbFile ?? dbFile) === dbFile) templates.push(file('auth/db/client', dbFile))
  }
  if (framework === 'express' || framework === 'fastify') templates.push(file('chat/node', `${dir}/node.ts`))
  if (framework === 'nextjs') {
    templates.push(
      file('templates/routes/nextjs', `${src}/app/api/notifications/[[...all]]/route.ts`, 'ask'),
      file('templates/page.tsx', `${src}/app/notifications/page.tsx`, 'ask'),
    )
  }

  const uiDir = framework === 'nextjs' ? `${dir}/ui` : frontend ? `${frontend}/src/sedim/notifications` : null
  if (uiDir) {
    templates.push(
      file('ui/notifications-client', `${uiDir}/notifications-client.ts`),
      file('ui/use-notifications', `${uiDir}/use-notifications.ts`),
      file('ui/Notifications', `${uiDir}/Notifications.tsx`),
    )
    if (features.includes('styled')) templates.push(file('ui/notifications.css', `${uiDir}/notifications.css`))
    if (push) {
      const root = framework === 'nextjs' ? '' : `${frontend}/`
      templates.push(file('chat/ui/push-client', `${uiDir}/push-client.ts`), file('chat/ui/push-sw.js', `${root}public/push-sw.js`))
    }
  }

  const entry = (c: DetectedContext) => c.codeArchitecture.appEntrypoint?.file ?? null
  const inject = (type: 'import' | 'route', variant: InjectionVariant) => ({ type, target: entry, variants: { [framework]: variant } })

  return {
    moduleName: 'notifications',
    version: '0.1.0',
    templates,
    injections: mount
      ? [
          inject('import', { payload: `import { ${mount.name} } from './sedim/notifications'`, anchor: 'import', position: 'after' }),
          inject('route', { payload: mount.route, anchor: mount.anchor, position: 'before' }),
        ]
      : [],
    dependencies: [...(isMongo ? ['mongodb'] : []), ...(ownUsers && orm === 'drizzle' && ctx.db.evidence.join().includes('needs @libsql/client') ? ['@libsql/client'] : []), ...(push ? ['web-push@3'] : [])],
    devDependencies: push ? ['@types/web-push@3'] : [],
    envVars: ownUsers
      ? [
          { key: 'DATABASE_URL', description: 'Database connection string.', example: 'postgresql://user:password@localhost:5432/mydb', required: true },
          { key: 'NOTIFICATIONS_SECRET', description: 'Random secret for push and for the links in emails.', example: 'openssl rand -hex 32', required: true },
          { key: 'APP_URL', description: 'Your app public base URL, for links in emails.', example: 'https://yourdomain.com', default: 'http://localhost:3000', required: true },
        ]
      : [],
    schemaTables: ['notification_inbox', 'notification_settings', ...(push ? ['notification_devices'] : [])],
    peerContracts: ownUsers ? [] : [{ module: 'auth', provides: ['users', 'sessions'], required: true }],
    ...(problems.length > 0 && { _unsupportedReasons: problems }),
  }
}
