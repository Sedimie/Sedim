import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { DetectedContext, PlanConfig } from '@sedim/core'
import { getRequiredTables } from './schema/index.js'
import type { AuthFeature } from './schema/index.js'

// ── Auth PlanConfig ───────────────────────────────────────────
// Stamping model:
//   - All auth files land under src/sedim/auth/ — user owns them, can edit freely
//   - Minimal injections into existing user files:
//       Next.js: stamp new files only (route handler + middleware) — no existing file touched
//       Express/Hono: one import + one mount line in their entry file
//   - Schema lands at src/sedim/auth/schema.ts — user adds it to their schema barrel
//   - User never has to hunt across their project to find auth code

/** A Turso address without the driver for it. */
const needsLibsql = (ctx: DetectedContext) => ctx.orm.value === 'drizzle' && ctx.db.evidence.join().includes('needs @libsql/client')
const DRIZZLE_ON_MONGO = "Found both Drizzle and MongoDB. Say which database Drizzle uses in sedim.config.ts: overrides: { db: 'postgres' }"

export function createAuthPlanConfig(
  ctx: DetectedContext,
  selectedFeatures: string[],
): PlanConfig {
  const src = ctx.structure.srcDir ?? 'src'
  const authDir = `${src}/sedim/auth`
  const framework = ctx.framework.value
  // without an ORM, MongoDB has queries of its own
  const isMongo = ctx.db.value === 'mongodb' && ctx.orm.value === 'none'
  const orm = isMongo ? 'mongodb' : ctx.orm.value
  const features = selectedFeatures as AuthFeature[]

  // ── unsupported stack — surface clearly ───────────────────
  const unsupportedReasons: string[] = []
  if (ctx.language.value === 'javascript') {
    unsupportedReasons.push('JavaScript-only projects are not yet supported. Auth requires TypeScript.')
  }
  if (!features.some(f => ['email-password', 'magic-link'].includes(f) || f.startsWith('oauth-'))) {
    unsupportedReasons.push('People need a way to create an account: add email-password, magic-link or an oauth provider.')
  }
  if (framework === 'unknown') unsupportedReasons.push('Framework could not be detected. Run sedim init first.')
  if (orm === 'none') unsupportedReasons.push('No ORM detected. Auth requires Drizzle or Prisma, or MongoDB.')
  if (orm === 'unknown') unsupportedReasons.push('ORM could not be detected. Run sedim init first.')
  if (orm === 'drizzle' && ctx.db.value === 'mongodb') unsupportedReasons.push(DRIZZLE_ON_MONGO)
  if (orm === 'prisma' && ctx.db.value === 'mongodb') {
    unsupportedReasons.push('With MongoDB, Sedim uses the mongodb driver, not Prisma.')
  }
  // the published CLI 1.0.3 would connect to them in a way that breaks
  if (['mysql', 'mongodb'].includes(ctx.db.value) && orm !== 'prisma' && !ctx.supports?.includes('feature-blocks')) {
    unsupportedReasons.push('This database needs a newer Sedim: npm install -g @sedim/cli@latest')
  }
  if (orm !== 'drizzle' && orm !== 'prisma' && !isMongo) {
    unsupportedReasons.push(`ORM "${orm}" is not supported yet. Use Drizzle or Prisma.`)
  }

  if (orm === 'drizzle' && ctx.db.evidence.join().includes('@planetscale/database')) {
    unsupportedReasons.push('The driver @planetscale/database is not supported. PlanetScale also works with mysql2, so install that instead.')
  }

  const d1 = ctx.db.evidence.join().match(/^D1 database "\w+" in (\S+)$/)?.[1]
  if (d1) {
    if (framework !== 'hono' || orm !== 'drizzle') unsupportedReasons.push('D1 works with Hono and Drizzle.')
    const wrangler = readFileSync(path.join(ctx.projectRoot, d1), 'utf8').replace(/^\s*(\/\/|#).*$/gm, '')
    const date = wrangler.match(/compatibility_date"?\s*[=:]\s*["']([\d-]+)/)?.[1] ?? ''
    // since that date, settings are in process.env
    if (!wrangler.includes('nodejs_compat') || date < '2025-04-01') {
      unsupportedReasons.push(`Auth needs the crypto and settings of Node. In ${d1}, add "nodejs_compat" to compatibility_flags, and set compatibility_date to 2025-04-01 or later.`)
    }
  }

  // ── schema tables — only what selected features need ──────
  const schemaTables = getRequiredTables(features)

  // ── templates — all land under src/sedim/auth/ ────────────
  const templates: PlanConfig['templates'] = []

  // Newer CLIs remove the code of unselected features, so its files can stay out too.
  // Older ones install every file whole, and then everything it imports has to be there.
  const oauth = features.some(f => f.startsWith('oauth-'))
  const needs = (...wanted: boolean[]) => !ctx.supports?.includes('feature-blocks') || wanted.some(Boolean)
  const has = (feature: AuthFeature) => features.includes(feature)
  const core: Record<string, boolean> = {
    'generate-token': true,
    session: true,
    'rate-limit': true,
    'rate-limit-store': true,
    'email-transport': true,
    'hash-password': needs(has('email-password')),
    pkce: needs(oauth),
    oidc: needs(oauth),
    totp: needs(has('totp')),
    'totp-crypto': needs(has('totp')),
    jwt: needs(has('jwt')),
    rbac: needs(has('rbac')),
    abac: needs(has('abac')),
  }
  for (const [name, wanted] of Object.entries(core)) {
    if (!wanted) continue
    templates.push({
      templateKey: `auth/core/${name}${d1 && name === 'hash-password' ? '-workers' : ''}`,
      outputPath: () => `${authDir}/core/${name}.ts`,
      overwriteStrategy: 'skip', // never overwrite — user may have customised
    })
  }

  // adapter types — always stamped
  templates.push({
    templateKey: 'auth/adapters/types',
    outputPath: () => `${authDir}/adapters/types.ts`,
    overwriteStrategy: 'skip',
  })

  // ORM adapter
  if (isMongo) {
    templates.push(
      { templateKey: 'auth/adapters/mongodb', outputPath: () => `${authDir}/adapters/mongodb.ts`, overwriteStrategy: 'skip' },
      { templateKey: 'auth/templates/db/mongo', outputPath: () => `${src}/sedim/mongo.ts`, overwriteStrategy: 'skip' },
    )
  } else if (orm === 'drizzle') {
    templates.push({
      templateKey: 'auth/adapters/drizzle',
      outputPath: () => `${authDir}/adapters/drizzle.ts`,
      overwriteStrategy: 'skip',
    })
  } else if (orm === 'prisma') {
    templates.push({
      templateKey: 'auth/adapters/prisma',
      outputPath: () => `${authDir}/adapters/prisma.ts`,
      overwriteStrategy: 'skip',
    })
  }

  // schema — lands in sedim/auth, not in user's db/schema
  if (orm === 'drizzle') {
    const db = ctx.db.value
    const dialect = db === 'mysql' ? 'mysql' : db === 'sqlite' ? 'sqlite' : 'pg'
    const schemaKey = dialect === 'pg' ? 'auth/schema/drizzle' : `auth/schema/drizzle-${dialect}`
    templates.push({
      templateKey: schemaKey,
      outputPath: () => `${authDir}/schema.ts`,
      overwriteStrategy: 'skip',
    })
  } else if (orm === 'prisma') {
    templates.push({
      templateKey: 'auth/schema/prisma',
      outputPath: () => `${authDir}/schema.prisma`,
      overwriteStrategy: 'skip',
    })
  }

  // framework adapter — stamp the right framework file + its dependencies.
  // These three source files live under src/adapters/framework/, and import their
  // siblings and ../../core via that two-level depth. Stamp them preserving the
  // framework/ directory so those relative imports resolve unchanged.
  templates.push({
    templateKey: `auth/adapters/framework/${framework}`,
    outputPath: () => `${authDir}/adapters/framework/${framework}.ts`,
    overwriteStrategy: 'skip',
  })
  // config and operations are imported by the framework adapter — must be stamped too
  templates.push({
    templateKey: 'auth/adapters/framework/framework-config',
    outputPath: () => `${authDir}/adapters/framework/framework-config.ts`,
    overwriteStrategy: 'skip',
  })
  templates.push({
    templateKey: 'auth/adapters/framework/account',
    outputPath: () => `${authDir}/adapters/framework/account.ts`,
    overwriteStrategy: 'skip',
  })
  for (const feature of ['teams', 'passkeys'] as const) {
    if (!needs(has(feature))) continue
    templates.push({
      templateKey: `auth/adapters/framework/${feature}`,
      outputPath: () => `${authDir}/adapters/framework/${feature}.ts`,
      overwriteStrategy: 'skip',
    })
  }
  templates.push({
    templateKey: 'auth/adapters/framework/operations',
    outputPath: () => `${authDir}/adapters/framework/operations.ts`,
    overwriteStrategy: 'skip',
  })

  // connections to other modules. With background jobs, emails are tried again when sending fails.
  // CLI 1.0.3 keeps all blocks, so it gets a file that has none
  const added = (file: string) => existsSync(path.join(ctx.projectRoot, src, 'sedim', file))
  const withJobs = added('jobs/engine.ts')
  // payments with a login of its own has other users
  const payments = path.join(ctx.projectRoot, src, 'sedim/payments/config.ts')
  const withPayments = existsSync(payments) && readFileSync(payments, 'utf8').includes('../auth/')
  const modules = [...(withJobs ? ['jobs'] : []), ...(withPayments ? ['payments'] : [])]
  const links = ctx.supports?.includes('feature-blocks') ? modules : []
  templates.push({
    templateKey: `auth/templates/links${links.length > 0 ? '-modules' : ''}`,
    outputPath: () => `${authDir}/links.ts`,
    overwriteStrategy: 'skip',
    links,
  })
  if (withJobs) templates.push({ templateKey: 'auth/templates/jobs', outputPath: () => `${authDir}/jobs.ts`, overwriteStrategy: 'skip', links: [] })

  // config file — user edits this to wire their db + providers
  templates.push({
    templateKey: 'auth/templates/config',
    outputPath: () => `${authDir}/config.ts`,
    overwriteStrategy: 'ask',
  })

  templates.push({
    templateKey: 'auth/templates/rules',
    outputPath: () => `${authDir}/rules.ts`,
    overwriteStrategy: 'ask',
  })
  // older CLIs cannot read .md templates
  if (ctx.supports?.includes('feature-blocks')) {
    templates.push({
      templateKey: 'auth/templates/AGENTS.md',
      outputPath: () => `${authDir}/AGENTS.md`,
      overwriteStrategy: 'skip',
    })
  }

  // barrel index
  templates.push({
    // only Next.js has a server getSession() and UI files next to the server code
    templateKey: framework === 'nextjs' ? 'auth/templates/index' : `auth/templates/index-${framework}`,
    outputPath: () => `${authDir}/index.ts`,
    overwriteStrategy: 'skip',
  })

  // ── UI components — conditional on selected features + ui style ──
  const uiStyle = selectedFeatures.includes('tailwind') ? 'tailwind'
    : selectedFeatures.includes('themed') ? 'themed'
    : 'headless'
  const extraForms = [has('totp') && 'TotpSetupForm', has('passkeys') && 'Passkeys', has('teams') && 'Teams'].filter(f => f !== false)

  // ── Stamp into detected React frontend companion ────────────
  // When Express/Hono is used alongside a React app (monorepo or sibling dirs),
  // we stamp UI components into the frontend so it can talk to the backend API.
  if (ctx.frontend && ctx.frontend.framework === 'react' && framework !== 'nextjs') {
    const fe = ctx.frontend
    // files are written relative to the project, and the frontend can be next to it
    const feAuthDir = `${path.relative(ctx.projectRoot, fe.absPath).replaceAll('\\', '/')}/src/sedim/auth`

    // auth-client — API calls to the backend (uses APP_URL env var)
    templates.push({
      templateKey: 'auth/ui/auth-client',
      outputPath: () => `${feAuthDir}/auth-client.ts`,
      overwriteStrategy: 'skip',
    })

    // useAuth hook
    templates.push({
      templateKey: 'auth/ui/use-auth',
      outputPath: () => `${feAuthDir}/use-auth.ts`,
      overwriteStrategy: 'skip',
    })

    // email+password forms
    if (selectedFeatures.includes('email-password')) {
      templates.push(
        { templateKey: `auth/ui/${uiStyle}/LoginForm`, outputPath: () => `${feAuthDir}/LoginForm.tsx`, overwriteStrategy: 'skip' },
        { templateKey: `auth/ui/${uiStyle}/SignupForm`, outputPath: () => `${feAuthDir}/SignupForm.tsx`, overwriteStrategy: 'skip' },
        { templateKey: `auth/ui/${uiStyle}/ForgotPasswordForm`, outputPath: () => `${feAuthDir}/ForgotPasswordForm.tsx`, overwriteStrategy: 'skip' },
        { templateKey: `auth/ui/${uiStyle}/ResetPasswordForm`, outputPath: () => `${feAuthDir}/ResetPasswordForm.tsx`, overwriteStrategy: 'skip' },
      )
    }

    // magic link form
    if (selectedFeatures.includes('magic-link')) {
      templates.push({
        templateKey: `auth/ui/${uiStyle}/MagicLinkForm`,
        outputPath: () => `${feAuthDir}/MagicLinkForm.tsx`,
        overwriteStrategy: 'skip',
      })
    }

    // oauth buttons
    if (selectedFeatures.some(f => f.startsWith('oauth-'))) {
      templates.push({
        templateKey: `auth/ui/${uiStyle}/OAuthButton`,
        outputPath: () => `${feAuthDir}/OAuthButton.tsx`,
        overwriteStrategy: 'skip',
      })
    }

    // totp form
    if (selectedFeatures.includes('totp')) {
      templates.push({
        templateKey: `auth/ui/${uiStyle}/TotpVerifyForm`,
        outputPath: () => `${feAuthDir}/TotpVerifyForm.tsx`,
        overwriteStrategy: 'skip',
      })
    }

    // forms with one look for every style, in the colors of the theme
    if (extraForms.length > 0) {
      for (const file of [...extraForms, 'form-styles']) {
        const path = `${feAuthDir}/${file}.${file === 'form-styles' ? 'ts' : 'tsx'}`
        templates.push({ templateKey: `auth/ui/${file}`, outputPath: () => path, overwriteStrategy: 'skip' })
      }
    }

    // themed CSS tokens
    if (uiStyle === 'themed') {
      const themeVariant = selectedFeatures.find(f => ['modern', 'minimal', 'colorful'].includes(f)) || 'modern'
      templates.push({
        templateKey: `auth/ui/themed/${themeVariant}-tokens.css`,
        outputPath: () => `${feAuthDir}/tokens.css`,
        overwriteStrategy: 'skip',
      })
    }
  }

  // ── Stamp into Next.js (native support) ────────────────────
  if (framework === 'nextjs') {
    templates.push({
      templateKey: 'auth/ui/auth-client',
      outputPath: () => `${authDir}/ui/auth-client.ts`,
      overwriteStrategy: 'skip',
    })
    templates.push({
      templateKey: 'auth/ui/use-auth',
      outputPath: () => `${authDir}/ui/use-auth.ts`,
      overwriteStrategy: 'skip',
    })

    // email+password forms
    if (selectedFeatures.includes('email-password')) {
      templates.push(
        { templateKey: `auth/ui/${uiStyle}/LoginForm`, outputPath: () => `${authDir}/ui/LoginForm.tsx`, overwriteStrategy: 'skip' },
        { templateKey: `auth/ui/${uiStyle}/SignupForm`, outputPath: () => `${authDir}/ui/SignupForm.tsx`, overwriteStrategy: 'skip' },
        { templateKey: `auth/ui/${uiStyle}/ForgotPasswordForm`, outputPath: () => `${authDir}/ui/ForgotPasswordForm.tsx`, overwriteStrategy: 'skip' },
        { templateKey: `auth/ui/${uiStyle}/ResetPasswordForm`, outputPath: () => `${authDir}/ui/ResetPasswordForm.tsx`, overwriteStrategy: 'skip' },
      )
    }

    // magic link form
    if (selectedFeatures.includes('magic-link')) {
      templates.push({
        templateKey: `auth/ui/${uiStyle}/MagicLinkForm`,
        outputPath: () => `${authDir}/ui/MagicLinkForm.tsx`,
        overwriteStrategy: 'skip',
      })
    }

    // oauth buttons
    if (selectedFeatures.some(f => f.startsWith('oauth-'))) {
      templates.push({
        templateKey: `auth/ui/${uiStyle}/OAuthButton`,
        outputPath: () => `${authDir}/ui/OAuthButton.tsx`,
        overwriteStrategy: 'skip',
      })
    }

    // totp form
    if (selectedFeatures.includes('totp')) {
      templates.push({
        templateKey: `auth/ui/${uiStyle}/TotpVerifyForm`,
        outputPath: () => `${authDir}/ui/TotpVerifyForm.tsx`,
        overwriteStrategy: 'skip',
      })
    }

    // forms with one look for every style, in the colors of the theme
    if (extraForms.length > 0) {
      for (const file of [...extraForms, 'form-styles']) {
        const path = `${authDir}/ui/${file}.${file === 'form-styles' ? 'ts' : 'tsx'}`
        templates.push({ templateKey: `auth/ui/${file}`, outputPath: () => path, overwriteStrategy: 'skip' })
      }
    }

    // themed CSS tokens
    if (uiStyle === 'themed') {
      const themeVariant = selectedFeatures.find(f => ['modern', 'minimal', 'colorful'].includes(f)) || 'modern'
      templates.push({
        templateKey: `auth/ui/themed/${themeVariant}-tokens.css`,
        outputPath: () => `${authDir}/ui/tokens.css`,
        overwriteStrategy: 'skip',
      })
    }

    // pages — stamp actual Next.js page files so /login, /signup etc work immediately
    const hasPasswordOrMagic = selectedFeatures.includes('email-password') || selectedFeatures.includes('magic-link')
    const hasOAuth = selectedFeatures.some(f => f.startsWith('oauth-'))

    if (hasPasswordOrMagic || hasOAuth) {
      templates.push({
        templateKey: 'auth/ui/pages/login-page',
        outputPath: () => `${src}/app/login/page.tsx`,
        overwriteStrategy: 'ask',
      })
    }
    if (selectedFeatures.includes('totp')) {
      templates.push(
        // the API redirects to these two addresses
        { templateKey: 'auth/templates/pages/login-verify', outputPath: () => `${src}/app/login/verify/page.tsx`, overwriteStrategy: 'ask' },
        { templateKey: 'auth/templates/pages/two-factor', outputPath: () => `${src}/app/two-factor/page.tsx`, overwriteStrategy: 'ask' },
      )
    }
    // invitations link to /join
    for (const page of [has('passkeys') && 'passkeys', has('teams') && 'teams', has('teams') && 'join']) {
      if (!page) continue
      templates.push({ templateKey: `auth/templates/pages/${page}`, outputPath: () => `${src}/app/${page}/page.tsx`, overwriteStrategy: 'ask' })
    }
    if (selectedFeatures.includes('email-password')) {
      templates.push({
        templateKey: 'auth/ui/pages/signup-page',
        outputPath: () => `${src}/app/signup/page.tsx`,
        overwriteStrategy: 'ask',
      })
      templates.push({
        templateKey: 'auth/ui/pages/forgot-password-page',
        outputPath: () => `${src}/app/forgot-password/page.tsx`,
        overwriteStrategy: 'ask',
      })
      templates.push({
        templateKey: 'auth/ui/pages/reset-password-page',
        outputPath: () => `${src}/app/reset-password/page.tsx`,
        overwriteStrategy: 'ask',
      })
    }
  }

  // a client for the user's own tests
  if (ctx.supports?.includes('feature-blocks')) {
    templates.push({
      templateKey: 'auth/templates/testing',
      outputPath: () => `${src}/sedim/testing.ts`,
      overwriteStrategy: 'skip',
    })
    // the checks sign people up, so they need a way to do that with one request
    if (has('email-password')) {
      templates.push({
        templateKey: 'auth/templates/people',
        outputPath: () => `${src}/sedim/people.ts`,
        overwriteStrategy: 'ask',
      })
      templates.push({
        templateKey: 'auth/templates/check',
        outputPath: () => `${authDir}/check.ts`,
        overwriteStrategy: 'skip',
      })
      if (has('passkeys')) {
        templates.push({
          templateKey: 'auth/templates/passkey-device',
          outputPath: () => `${authDir}/passkey-device.ts`,
          overwriteStrategy: 'skip',
        })
      }
    }
  }

  // DB adapter wiring file — one level above sedim/auth
  templates.push({
    templateKey: `auth/templates/adapter/${d1 ? 'd1' : orm}`,
    outputPath: () => `${src}/sedim/auth-adapter.ts`,
    overwriteStrategy: 'ask',
  })

  // DB client — stamp src/db/index.ts unless the project has its `db` somewhere else
  // uses the detected driver to generate the correct Drizzle setup
  const dbFile = `${src}/db/index.ts`
  if (orm === 'drizzle' && (ctx.structure.dbFile ?? dbFile) === dbFile) {
    templates.push({
      templateKey: 'auth/db/client',
      outputPath: () => dbFile,
      overwriteStrategy: 'skip', // never overwrite — user may have customised their db client
    })
  } else if (orm === 'prisma') {
    templates.push({
      templateKey: 'auth/templates/db/prisma-client',
      outputPath: () => `${src}/lib/prisma.ts`,
      overwriteStrategy: 'skip',
    })
  }

  // Next.js: new files only — no existing file touched
  if (framework === 'nextjs') {
    templates.push({
      templateKey: 'auth/templates/routes/nextjs',
      outputPath: () => `${src}/app/api/auth/[...all]/route.ts`,
      overwriteStrategy: 'ask',
    })
    templates.push({
      templateKey: 'auth/templates/middleware/nextjs',
      outputPath: () => 'middleware.ts',
      overwriteStrategy: 'ask',
    })
  }

  // Express: router + middleware inside sedim/auth
  if (framework === 'express') {
    templates.push({
      templateKey: 'auth/templates/routes/express',
      outputPath: () => `${authDir}/router.ts`,
      overwriteStrategy: 'skip',
    })
    templates.push({
      templateKey: 'auth/templates/middleware/express',
      outputPath: () => `${authDir}/middleware.ts`,
      overwriteStrategy: 'skip',
    })
  }

  // Hono: routes inside sedim/auth
  if (framework === 'hono') {
    templates.push({
      templateKey: 'auth/templates/routes/hono',
      outputPath: () => `${authDir}/routes.ts`,
      overwriteStrategy: 'skip',
    })
  }

  // Fastify: routes + middleware inside sedim/auth
  if (framework === 'fastify') {
    templates.push({
      templateKey: 'auth/templates/routes/fastify',
      outputPath: () => `${authDir}/routes.ts`,
      overwriteStrategy: 'skip',
    })
    templates.push({
      templateKey: 'auth/templates/middleware/fastify',
      outputPath: () => `${authDir}/middleware.ts`,
      overwriteStrategy: 'skip',
    })
  }

  // ── injections — minimal, only where unavoidable ──────────
  const injections: PlanConfig['injections'] = []

  // themed variant: inject tokens.css import into root layout
  if (framework === 'nextjs' && uiStyle === 'themed') {
    injections.push({
      type: 'import',
      target: (c: DetectedContext) => {
        const s = c.structure.srcDir ?? 'src'
        return `${s}/app/layout.tsx`
      },
      variants: {
        nextjs: {
          payload: `import '@/sedim/auth/ui/tokens.css'`,
          anchor: `export default`,
          position: 'before',
        },
      },
    })
  }

  // Express: one import + one mount in entry file — unavoidable
  if (framework === 'express') {
    injections.push({
      type: 'import',
      target: (c: DetectedContext) => c.codeArchitecture.appEntrypoint?.file ?? null,
      variants: {
        express: {
          payload: `import { authRouter } from './sedim/auth'`,
          anchor: `import`,
          position: 'after',
        },
      },
    })
    injections.push({
      type: 'route',
      target: (c: DetectedContext) => c.codeArchitecture.appEntrypoint?.file ?? null,
      variants: {
        express: {
          payload: `app.use('/auth', authRouter)`,
          anchor: `app.listen`,
          position: 'before',
        },
      },
    })
  }

  // Hono: one import + one mount in entry file — unavoidable
  if (framework === 'hono') {
    injections.push({
      type: 'import',
      target: (c: DetectedContext) => c.codeArchitecture.appEntrypoint?.file ?? null,
      variants: {
        hono: {
          payload: `import { authRoutes } from './sedim/auth'`,
          anchor: `import`,
          position: 'after',
        },
      },
    })
    injections.push({
      type: 'route',
      target: (c: DetectedContext) => c.codeArchitecture.appEntrypoint?.file ?? null,
      variants: {
        hono: {
          payload: `app.route('/auth', authRoutes)`,
          anchor: `export default`,
          position: 'before',
        },
      },
    })
  }

  // Fastify: one import + one register in entry file — unavoidable
  if (framework === 'fastify') {
    injections.push({
      type: 'import',
      target: (c: DetectedContext) => c.codeArchitecture.appEntrypoint?.file ?? null,
      variants: {
        fastify: {
          payload: `import { authPlugin } from './sedim/auth'`,
          anchor: `import`,
          position: 'after',
        },
      },
    })
    injections.push({
      type: 'route',
      target: (c: DetectedContext) => c.codeArchitecture.appEntrypoint?.file ?? null,
      variants: {
        fastify: {
          payload: `app.register(authPlugin, { prefix: '/auth' })`,
          anchor: `app.listen`,
          position: 'before',
        },
      },
    })
  }

  // ── dependencies ──────────────────────────────────────────
  // argon2 0.45 crashes Node 20 (segfault on the first hash). Try newer versions on Node 20 before raising this.
  const dependencies: string[] = isMongo ? ['mongodb'] : []
  if (needsLibsql(ctx)) dependencies.push('@libsql/client')
  if (core['hash-password'] && !d1) dependencies.push('argon2@0.44')
  if (core['oidc']) dependencies.push('jose')
  // 14 needs Node 22
  if (needs(has('passkeys'))) dependencies.push('@simplewebauthn/server@13')
  if (needs(has('passkeys')) && templates.some(t => t.templateKey === 'auth/ui/auth-client')) dependencies.push('@simplewebauthn/browser@13')
  // email features use nodemailer (lazy-imported) as the default SMTP transport
  const devDependencies: string[] = []
  // every install sends notices and links about the account
  dependencies.push('nodemailer')
  devDependencies.push('@types/nodemailer')

  // the 2FA setup form draws the QR code in the browser, so the secret is never sent to a QR service
  if (templates.some(t => t.templateKey === 'auth/ui/TotpSetupForm')) {
    dependencies.push('qrcode')
    devDependencies.push('@types/qrcode')
  }

  // ── env vars — filtered by selected features ──────────────
  const envVars: PlanConfig['envVars'] = [
    {
      key: 'DATABASE_URL',
      description: 'Database connection string. Turso: libsql://<name>.turso.io?authToken=<token>',
      example: 'postgresql://user:password@localhost:5432/mydb',
      required: true,
    },
    {
      key: 'AUTH_SECRET',
      description: 'Random secret for signing session tokens. Min 32 characters.',
      example: 'openssl rand -hex 32',
      required: true,
    },
    {
      key: 'APP_URL',
      description: 'Your app public base URL. Used for OAuth redirect URIs and email links.',
      example: 'https://yourdomain.com',
      default: 'http://localhost:3000',
      required: true,
    },
  ]

  if (selectedFeatures.includes('oauth-google')) {
    envVars.push(
      { key: 'GOOGLE_CLIENT_ID', description: 'Google OAuth client ID from console.cloud.google.com', required: true },
      { key: 'GOOGLE_CLIENT_SECRET', description: 'Google OAuth client secret', required: true },
    )
  }
  if (selectedFeatures.includes('oauth-github')) {
    envVars.push(
      { key: 'GITHUB_CLIENT_ID', description: 'GitHub OAuth client ID from github.com/settings/developers', required: true },
      { key: 'GITHUB_CLIENT_SECRET', description: 'GitHub OAuth client secret', required: true },
    )
  }
  if (selectedFeatures.includes('oauth-discord')) {
    envVars.push(
      { key: 'DISCORD_CLIENT_ID', description: 'Discord OAuth client ID from discord.com/developers', required: true },
      { key: 'DISCORD_CLIENT_SECRET', description: 'Discord OAuth client secret', required: true },
    )
  }
  envVars.push(
    { key: 'SMTP_HOST', description: 'SMTP server hostname (e.g. smtp.resend.com)', required: true },
    { key: 'SMTP_PORT', description: 'SMTP port — 587 for TLS, 465 for SSL', example: '587', default: '587', required: true },
    { key: 'SMTP_USER', description: 'SMTP username', required: true },
    { key: 'SMTP_PASS', description: 'SMTP password or API key', required: true },
    { key: 'SMTP_FROM', description: 'From address for auth emails', example: 'auth@yourdomain.com', required: true },
  )

  if (d1) envVars.shift() // the database is a binding there

  return {
    moduleName: 'auth',
    version: '0.1.0',
    templates,
    injections,
    dependencies,
    devDependencies,
    envVars,
    schemaTables,
    peerContracts: [],
    ...(unsupportedReasons.length > 0 ? { _unsupportedReasons: unsupportedReasons } : {}),
  } as PlanConfig
}
