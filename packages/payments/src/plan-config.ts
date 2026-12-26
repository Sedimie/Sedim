import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { DetectedContext, InjectionVariant, PlanConfig, TemplateConfig } from '@sedim/core'

const MOUNT: Record<string, { name: string; route: string; anchor: string }> = {
  express: { name: 'paymentsRouter', route: `app.use('/payments', paymentsRouter)`, anchor: 'app.listen' },
  fastify: { name: 'paymentsPlugin', route: `app.register(paymentsPlugin, { prefix: '/payments' })`, anchor: 'app.listen' },
  hono: { name: 'paymentsRoutes', route: `app.route('/payments', paymentsRoutes)`, anchor: 'export default' },
}

export function createPaymentsPlanConfig(ctx: DetectedContext, features: string[]): PlanConfig {
  const src = ctx.structure.srcDir ?? 'src'
  const dir = `${src}/sedim/payments`
  const framework = ctx.framework.value
  const isMongo = ctx.db.value === 'mongodb' && ctx.orm.value === 'none'
  const orm = isMongo ? 'mongodb' : ctx.orm.value
  const mount = MOUNT[framework]
  const installed = (file: string) => existsSync(path.join(ctx.projectRoot, src, 'sedim', file))

  const ownUsers = features.includes('own-users')
  const react = ctx.frontend?.framework === 'react' ? ctx.frontend.absPath : null
  const authConfig = path.join(ctx.projectRoot, src, 'sedim/auth/adapters/framework/framework-config.ts')
  // files are written relative to the project, and the frontend can be next to it
  const frontend = react && path.relative(ctx.projectRoot, react).replaceAll('\\', '/')

  const problems = [
    !ctx.supports?.includes('feature-blocks') && 'Payments need a newer Sedim: npm install -g @sedim/cli@latest',
    !ownUsers && !installed('auth/config.ts') && 'Run `sedim add auth` first, or use the login you have: `sedim add payments --with own-users`.',
    // or accounts could be deleted while their subscription goes on
    !ownUsers && existsSync(authConfig) && !readFileSync(authConfig, 'utf8').includes('onDelete') && 'Your auth is from an older Sedim. Run `sedim upgrade auth` first, so a deleted account also ends its subscription.',
    ctx.db.evidence.join().startsWith('D1 database') && 'Payments do not run on Cloudflare Workers yet. They work on a server, also with Turso.',
    ctx.language.value === 'javascript' && 'JavaScript projects are not supported yet. Payments need TypeScript.',
    framework !== 'nextjs' && !mount && 'Payments work with Next.js, Express, Hono and Fastify.',
    orm !== 'drizzle' && orm !== 'prisma' && !isMongo && 'Payments need Drizzle or Prisma, or MongoDB.',
    orm === 'drizzle' && ctx.db.value === 'mongodb' && "Found both Drizzle and MongoDB. Say which database Drizzle uses in sedim.config.ts: overrides: { db: 'postgres' }",
    orm === 'prisma' && ctx.db.value === 'mongodb' && 'With MongoDB, Sedim uses the mongodb driver, not Prisma.',
    orm === 'drizzle' && ctx.db.evidence.join().includes('@planetscale/database') && 'The driver @planetscale/database is not supported. PlanetScale also works with mysql2, so install that instead.',
  ].filter(problem => typeof problem === 'string')

  const file = (templateKey: string, outputPath: string, overwriteStrategy: 'skip' | 'ask' = 'skip'): TemplateConfig => ({
    templateKey: /^(auth|chat)\//.test(templateKey) ? templateKey : `payments/${templateKey}`,
    outputPath: () => outputPath,
    overwriteStrategy,
  })

  const templates = [
    ...['types', 'access', 'sync', 'webhook', 'stripe', 'service', 'handler'].map(name => file(name, `${dir}/${name}.ts`)),
    file(`db-${orm}`, `${dir}/db.ts`),
    ...(isMongo ? [] : [orm === 'prisma' ? file('schema.prisma', `${dir}/schema.prisma`) : file({ sqlite: 'schema', mysql: 'schema-mysql' }[ctx.db.value as string] ?? 'schema-pg', `${dir}/schema.ts`)]),
    file(`templates/adapter/${orm}`, `${src}/sedim/payments-adapter.ts`, 'ask'),
    file('templates/config', `${dir}/config.ts`, 'ask'),
    file('templates/plans', `${dir}/plans.ts`, 'ask'),
    { ...file('templates/links', `${dir}/links.ts`), links: installed('notifications/links.ts') ? ['notifications'] : [] },
    file('templates/index', `${dir}/index.ts`),
    // an auth from an older CLI has no testing.ts
    { ...file('templates/check', `${dir}/check.ts`), links: !ownUsers && installed('testing.ts') ? ['testing'] : [] },
    file('templates/fake-stripe', `${dir}/fake-stripe.ts`),
    file('templates/AGENTS.md', `${dir}/AGENTS.md`),
  ]
  if (ownUsers) {
    templates.push(file('templates/users', `${src}/sedim/payment-users.ts`, 'ask'))
    // auth brings these, so without auth payments have to
    const dbFile = `${src}/db/index.ts`
    if (isMongo) templates.push(file('auth/templates/db/mongo', `${src}/sedim/mongo.ts`))
    else if (orm === 'prisma') templates.push(file('auth/templates/db/prisma-client', `${src}/lib/prisma.ts`))
    else if ((ctx.structure.dbFile ?? dbFile) === dbFile) templates.push(file('auth/db/client', dbFile))
  }
  if (framework === 'express' || framework === 'fastify') templates.push(file('chat/node', `${dir}/node.ts`))
  if (framework === 'nextjs') {
    templates.push(
      file('templates/routes/nextjs', `${src}/app/api/payments/[[...all]]/route.ts`, 'ask'),
      file('templates/page.tsx', `${src}/app/billing/page.tsx`, 'ask'),
    )
  }

  const uiDir = framework === 'nextjs' ? `${dir}/ui` : frontend ? `${frontend}/src/sedim/payments` : null
  if (uiDir) {
    templates.push(
      file('ui/payments-client', `${uiDir}/payments-client.ts`),
      file('ui/Billing', `${uiDir}/Billing.tsx`),
    )
    if (features.includes('styled')) templates.push(file('ui/billing.css', `${uiDir}/billing.css`))
  }

  const entry = (c: DetectedContext) => c.codeArchitecture.appEntrypoint?.file ?? null
  const inject = (type: 'import' | 'route', variant: InjectionVariant) => ({ type, target: entry, variants: { [framework]: variant } })

  return {
    moduleName: 'payments',
    version: '0.1.0',
    templates,
    injections: mount
      ? [
          inject('import', { payload: `import { ${mount.name} } from './sedim/payments'`, anchor: 'import', position: 'after' }),
          // Stripe signs the exact bytes, so this comes before any body parser
          ...(framework === 'express' ? [inject('route', { payload: `app.use('/payments/webhook', paymentsRouter)`, anchor: 'express()', position: 'after', exact: true })] : []),
          inject('route', { payload: mount.route, anchor: mount.anchor, position: 'before' }),
        ]
      : [],
    dependencies: [...(isMongo ? ['mongodb'] : []), ...(ownUsers && orm === 'drizzle' && ctx.db.evidence.join().includes('needs @libsql/client') ? ['@libsql/client'] : []), 'stripe@23'],
    devDependencies: [],
    envVars: [
      ...(ownUsers ? [{ key: 'DATABASE_URL', description: 'Database connection string.', example: 'postgresql://user:password@localhost:5432/mydb', required: true }] : []),
      { key: 'STRIPE_SECRET_KEY', description: 'Test key of Stripe. Live keys are refused.', example: 'sk_test_...', required: true },
      { key: 'STRIPE_WEBHOOK_SECRET', description: 'Shown by "stripe listen", or at the webhook in Stripe.', example: 'whsec_...', required: true },
      { key: 'APP_URL', description: 'Your app public base URL. Stripe sends people back to it.', example: 'https://yourdomain.com', default: 'http://localhost:3000', required: true },
    ],
    schemaTables: ['payment_customers'],
    peerContracts: ownUsers ? [] : [{ module: 'auth', provides: ['users', 'sessions'], required: true }],
    ...(problems.length > 0 && { _unsupportedReasons: problems }),
  }
}
