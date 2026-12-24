import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DetectedContext } from '../planning/types'
import { DEFAULT_PACKAGES_URL } from '../shared/constants'
import { RegistryError } from '../shared/errors.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Locates the local monorepo `packages/` directory if running within the repository
// or if the SEDIM_LOCAL_PATH environment variable is configured.
function isSedimRepo(packagesDir: string): boolean {
  try {
    const pkg = fs.readFileSync(path.join(packagesDir, 'cli', 'package.json'), 'utf8')
    return JSON.parse(pkg).name === '@sedim/cli'
  } catch {
    return false
  }
}

export function findMonorepoPackagesRoot(startDir = __dirname): string | null {
  if (process.env['SEDIM_LOCAL_PATH']) {
    const override = path.resolve(process.env['SEDIM_LOCAL_PATH'])
    if (fs.existsSync(override)) {
      return override
    }
  }

  let cur = startDir
  while (cur !== path.dirname(cur)) {
    const packagesDir = path.join(cur, 'packages')
    // Only this repository. A user's own monorepo can have a packages/auth too.
    if (isSedimRepo(packagesDir)) {
      return packagesDir
    }
    cur = path.dirname(cur)
  }
  return null
}

async function tryReadLocalFile(filePath: string): Promise<string | null> {
  try {
    return await fsPromises.readFile(filePath, 'utf-8')
  } catch {
    return null
  }
}

// Attempts to resolve a template file locally from packages/<module>/src/
export async function resolveLocalTemplate(
  moduleName: string,
  relPath: string,
): Promise<string | null> {
  const packagesRoot = findMonorepoPackagesRoot()
  if (!packagesRoot) return null

  const localSrc = path.join(packagesRoot, moduleName, 'src')
  if (!fs.existsSync(localSrc)) return null

  // 1. If relPath already contains a file extension, check exact match
  if (/\.(ts|tsx|css|prisma)$/.test(relPath)) {
    const exact = await tryReadLocalFile(path.join(localSrc, relPath))
    if (exact !== null) return exact

    const templateExact = await tryReadLocalFile(path.join(localSrc, 'templates', relPath))
    if (templateExact !== null) return templateExact
    return null
  }

  // 2. Try with extensions in local module src/
  for (const ext of ['ts', 'tsx', 'css', 'prisma']) {
    const candidate = path.join(localSrc, `${relPath}.${ext}`)
    const content = await tryReadLocalFile(candidate)
    if (content !== null) return content
  }

  // 3. Try with templates/ directory
  for (const ext of ['ts', 'tsx']) {
    const candidate = path.join(localSrc, 'templates', `${relPath}.${ext}`)
    const content = await tryReadLocalFile(candidate)
    if (content !== null) return content
  }

  const asIs = path.join(localSrc, 'templates', relPath)
  const asIsContent = await tryReadLocalFile(asIs)
  if (asIsContent !== null) return asIsContent

  return null
}

// ── Template resolution ───────────────────────────────────────
// Fetches template content from the remote GitHub registry.
//
// templateKey format: "auth/core/hash-password"
//
// Remote URLs:
//   - templates/<module>/<key>.ts  → https://raw.githubusercontent.com/sedimie/Sedim/main/packages/<module>/src/templates/<key>.ts
//   - verbatim: <module>/<key>.ts  → https://raw.githubusercontent.com/sedimie/Sedim/main/packages/<module>/src/<key>.ts
//
// The fetched content has {{PLACEHOLDER}} substitutions applied before being returned.

export async function resolveTemplate(
  templateKey: string,
  ctx: DetectedContext,
  selectedFeatures: string[] = [],
  packagesUrl = DEFAULT_PACKAGES_URL,
): Promise<string> {
  const [moduleName, ...rest] = templateKey.split('/')
  if (!moduleName || rest.length === 0) {
    throw new Error(`Invalid templateKey: "${templateKey}"`)
  }

  const relPath = rest.join('/')

  // ── Special case: generated page content ─────────────────
  // These keys produce fully generated content — no network fetch needed.
  const generatedKeys: Record<string, (f: string[], c: DetectedContext) => string> = {
    'ui/pages/login-page': f => buildLoginPage(f),
    'ui/pages/signup-page': f => buildSignupPage(f),
    'ui/pages/forgot-password-page': f => buildForgotPage(f),
    'ui/pages/reset-password-page': f => buildResetPage(f),
    'db/client': (_f, c) => buildDbClientFile(c),
  }
  if (generatedKeys[relPath]) {
    return generatedKeys[relPath](selectedFeatures, ctx)
  }

  let content: string | null = null

  // 1. Try local-first resolution (monorepo packages/ or SEDIM_LOCAL_PATH)
  content = await resolveLocalTemplate(moduleName, relPath)

  // 2. Fall back to remote fetch (GitHub raw content)
  if (content === null) {
    let found = false

    // Try as-is (for files that already have their extension in the templateKey)
    const asIsUrl = `${packagesUrl}/${moduleName}/src/${relPath}`
    const asIsFetched = await tryFetch(asIsUrl)
    if (asIsFetched !== null) {
      content = asIsFetched
      found = true
    } else {
      // Try with each extension appended (for files without extension in templateKey)
      for (const tryExt of ['ts', 'tsx', 'css', 'prisma']) {
        const url = `${packagesUrl}/${moduleName}/src/${relPath}.${tryExt}`
        const raw = await tryFetch(url)
        if (raw !== null) {
          content = raw
          found = true
          break
        }
      }
    }

    if (!found) {
      // Try templates/ dir as fallback (for UI pages that live under templates/)
      // Try as-is first for files with existing extensions, then with .ts appended
      const templateAsIs = `${packagesUrl}/${moduleName}/src/templates/${relPath}`
      const fetchedAsIs = await tryFetch(templateAsIs)
      if (fetchedAsIs !== null) {
        content = fetchedAsIs
        found = true
      } else {
        const templateUrl = `${packagesUrl}/${moduleName}/src/templates/${relPath}.ts`
        const fetched = await tryFetch(templateUrl)
        if (fetched !== null) {
          content = fetched
          found = true
        }
      }
    }

    if (!found || content === null) {
      throw new Error(
        `Template not found for key "${templateKey}". ` +
          `Checked:\n  ${packagesUrl}/${moduleName}/src/${relPath}.[ts|tsx|css|prisma]\n  ${packagesUrl}/${moduleName}/src/templates/${relPath}.ts`,
      )
    }
  }

  // Apply substitutions and strip .js extensions
  content = applySubstitutions(content, ctx, selectedFeatures)
  if (!relPath.endsWith('.css') && !relPath.endsWith('.prisma')) {
    content = stripRelativeJsExtensions(content)
  }

  return content
}

export async function tryFetch(url: string, timeoutMs = 10_000): Promise<string | null> {
  let res: Response
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      res = await fetch(url, { signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  } catch (err: unknown) {
    const error = err as { name?: string; message?: string }
    if (error?.name === 'AbortError') {
      throw new RegistryError(
        `Connection timed out (${timeoutMs}ms) while fetching template from ${url}`,
        err,
        'Check your internet connection or configure a local template directory.',
      )
    }
    throw new RegistryError(
      `Network error connecting to registry at ${url}: ${error?.message ?? 'Unknown error'}`,
      err,
      'Check your internet connection or proxy settings.',
    )
  }

  // 404 indicates candidate file does not exist at this path/extension — allow normal fallback
  if (res.status === 404) {
    return null
  }

  // 429 indicates GitHub rate limit exceeded
  if (res.status === 429) {
    throw new RegistryError(
      `GitHub API rate limit exceeded while fetching template from ${url}`,
      undefined,
      'Wait for your GitHub rate limit to reset, or configure a local registry in sedim.config.ts.',
    )
  }

  // 5xx indicates upstream registry server error
  if (res.status >= 500) {
    throw new RegistryError(
      `Registry server returned HTTP ${res.status} when fetching ${url}`,
      undefined,
      'Check https://www.githubstatus.com or retry in a few moments.',
    )
  }

  if (!res.ok) {
    throw new RegistryError(
      `Unexpected HTTP ${res.status} response from registry at ${url}`,
      undefined,
      'Verify your network connection and retry.',
    )
  }

  return res.text()
}

// ── Substitution variables ────────────────────────────────────

// Strips .js extensions from relative imports (static, dynamic, and side-effect)
// so bundlers (Next.js Turbopack, Vite, webpack) can resolve them. Only touches
// imports starting with ./ or ../ to avoid breaking third-party package imports
// like 'drizzle-orm/neon-http' or 'argon2'.
export function stripRelativeJsExtensions(content: string): string {
  return content.replace(
    /((?:from\s+|import\s*\(\s*|import\s+)['"`])(\.\.?\/[^'"`]*?)\.js(['"`])/g,
    '$1$2$3',
  )
}

function applySubstitutions(
  content: string,
  ctx: DetectedContext,
  selectedFeatures: string[],
): string {
  const src = ctx.structure.srcDir ?? 'src'
  const authDir = `${src}/sedim/auth`

  const vars: Record<string, string> = {
    AUTH_DIR: authDir,
    SRC_DIR: src,
    FRAMEWORK: ctx.framework.value,
    ORM: ctx.orm.value,
    DB: ctx.db.value,
    ROUTE_TO_AUTH_IMPORT: routeToAuthImport(),
    MIDDLEWARE_TO_AUTH_IMPORT: middlewareToAuthImport(src),
    PROVIDERS_IMPORT: buildProvidersImport(selectedFeatures),
    PROVIDERS_CONFIG: buildProvidersConfig(selectedFeatures),
    // relative import from src/sedim/auth-adapter.ts to the user's db instance
    DB_INSTANCE_IMPORT: resolveDbInstanceImport(ctx),
    // cookie name — matches the default in framework-config.ts
    COOKIE_NAME: 'auth_session',
    // conditional UI component exports for the barrel index
    UI_EXPORTS: buildUiExports(selectedFeatures),
    // page content — generated based on selected features
    LOGIN_PAGE: buildLoginPage(selectedFeatures),
    SIGNUP_PAGE: buildSignupPage(selectedFeatures),
    FORGOT_PAGE: buildForgotPage(selectedFeatures),
    RESET_PAGE: buildResetPage(selectedFeatures),
    // API base path — /api/auth for Next.js, /auth for Express/Hono
    API_BASE_PATH: buildApiBasePath(ctx),
  }

  return content.replace(/\{\{(\w+)\}\}/g, (_, key: string) => vars[key] ?? `{{${key}}}`)
}

function routeToAuthImport(): string {
  // route is at: src/app/api/auth/[...all]/route.ts
  // auth is at:  src/sedim/auth/
  // relative:    ../../../../sedim/auth
  return '../../../../sedim/auth'
}

function middlewareToAuthImport(src: string): string {
  // middleware.ts is at project root
  return `./${src}/sedim/auth`
}

// resolves the relative import path from src/sedim/auth-adapter.ts to the user's db instance.
// auth-adapter.ts lands at src/sedim/auth-adapter.ts, so imports go up one level to src/
// then into the db directory. We check common Drizzle conventions in priority order.
function resolveDbInstanceImport(ctx: DetectedContext): string {
  const src = ctx.structure.srcDir ?? 'src'
  // common Drizzle db export locations, relative to src/sedim/
  // priority: db/index > db/client > db > lib/db
  const candidates = [
    `../${src}/db/index.js`,
    `../${src}/db/client.js`,
    `../${src}/db.js`,
    `../${src}/lib/db/index.js`,
    `../${src}/lib/db.js`,
  ]
  // auth-adapter.ts is at src/sedim/, so relative to that: ../db/index.js
  // we can't do async file existence checks here (sync context), so use the
  // most common convention and let the comment guide the user if it's wrong
  return `../db/index.js`
}

// builds conditional UI component exports for the barrel index
function buildUiExports(features: string[]): string {
  const lines: string[] = []
  if (features.includes('email-password')) {
    lines.push(`export { LoginForm } from './ui/LoginForm.js'`)
    lines.push(`export { SignupForm } from './ui/SignupForm.js'`)
    lines.push(`export { ForgotPasswordForm } from './ui/ForgotPasswordForm.js'`)
    lines.push(`export { ResetPasswordForm } from './ui/ResetPasswordForm.js'`)
  }
  if (features.includes('magic-link')) {
    lines.push(`export { MagicLinkForm } from './ui/MagicLinkForm.js'`)
  }
  if (features.some(f => f.startsWith('oauth-'))) {
    lines.push(`export { OAuthButton } from './ui/OAuthButton.js'`)
  }
  if (features.includes('totp')) {
    lines.push(`export { TotpVerifyForm } from './ui/TotpVerifyForm.js'`)
  }
  return lines.length > 0 ? lines.join('\n') : ''
}

// builds the provider import line for config.ts based on selected features
function buildProvidersImport(features: string[]): string {
  const providerFns: string[] = []
  if (features.includes('oauth-google')) providerFns.push('googleProvider')
  if (features.includes('oauth-github')) providerFns.push('githubProvider')
  if (features.includes('oauth-discord')) providerFns.push('discordProvider')
  if (providerFns.length === 0) return ''
  return `import { ${providerFns.join(', ')} } from './adapters/framework/framework-config.js'`
}

// builds the providers array for authConfig based on selected features
function buildProvidersConfig(features: string[]): string {
  const lines: string[] = []
  if (features.includes('oauth-google')) {
    lines.push(
      `    googleProvider(process.env['GOOGLE_CLIENT_ID']!, process.env['GOOGLE_CLIENT_SECRET']!),`,
    )
  }
  if (features.includes('oauth-github')) {
    lines.push(
      `    githubProvider(process.env['GITHUB_CLIENT_ID']!, process.env['GITHUB_CLIENT_SECRET']!),`,
    )
  }
  if (features.includes('oauth-discord')) {
    lines.push(
      `    discordProvider(process.env['DISCORD_CLIENT_ID']!, process.env['DISCORD_CLIENT_SECRET']!),`,
    )
  }
  if (lines.length === 0) return ''
  return `  providers: [\n${lines.join('\n')}\n  ],`
}

// ── Page builders ─────────────────────────────────────────────
// Generate full Next.js page files based on selected features.
// These are the actual pages the user navigates to — /login, /signup, etc.

function buildLoginPage(features: string[]): string {
  const hasPassword = features.includes('email-password')
  const hasMagicLink = features.includes('magic-link')
  const oauthProviders = features
    .filter(f => f.startsWith('oauth-'))
    .map(f => f.replace('oauth-', '')) as string[]
  const hasOAuth = oauthProviders.length > 0
  const isThemed = features.includes('themed')
  const themeVariant = features.find(f => ['modern', 'minimal', 'colorful'].includes(f)) ?? 'modern'

  const borderColor = isThemed ? 'var(--auth-border)' : '#e5e7eb'
  const mutedColor = isThemed ? 'var(--auth-muted)' : '#6b7280'
  const fgColor = isThemed ? 'var(--auth-fg)' : 'inherit'

  const imports: string[] = ["'use client'", '']
  if (hasPassword) imports.push(`import { LoginForm } from '@/sedim/auth/ui/LoginForm'`)
  if (hasMagicLink) imports.push(`import { MagicLinkForm } from '@/sedim/auth/ui/MagicLinkForm'`)
  if (hasOAuth) imports.push(`import { OAuthButton } from '@/sedim/auth/ui/OAuthButton'`)

  const divider = [
    `      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>`,
    `        <hr style={{ flex: 1, border: 'none', borderTop: '1px solid ${borderColor}', margin: 0 }} />`,
    `        <span style={{ color: '${mutedColor}', fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 500 }}>or</span>`,
    `        <hr style={{ flex: 1, border: 'none', borderTop: '1px solid ${borderColor}', margin: 0 }} />`,
    `      </div>`,
  ].join('\n')

  const body: string[] = []

  if (hasOAuth) {
    body.push(`      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.625rem' }}>`)
    for (const p of oauthProviders) {
      body.push(`        <OAuthButton provider="${p}" />`)
    }
    body.push(`      </div>`)
  }

  if (hasOAuth && (hasPassword || hasMagicLink)) body.push(divider)
  if (hasPassword) body.push(`      <LoginForm redirectTo="/dashboard" />`)
  if (hasMagicLink) {
    if (hasPassword) body.push(divider)
    body.push(`      <MagicLinkForm />`)
  }

  if (hasPassword) {
    body.push(
      `      <p style={{ textAlign: 'center', fontSize: '0.8125rem', color: '${mutedColor}', margin: 0 }}>`,
    )
    body.push(
      `        Don't have an account?{' '}<a href="/signup" style={{ color: '${fgColor}', fontWeight: 600, textDecoration: 'none' }}>Sign up</a>`,
    )
    body.push(`      </p>`)
  }

  if (!isThemed) {
    return [
      ...imports,
      '',
      `// src/app/login/page.tsx — edit freely`,
      `export default function LoginPage() {`,
      `  return (`,
      `    <main style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', padding: '2rem' }}>`,
      `      <div style={{ width: '100%', maxWidth: '24rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>`,
      `        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, textAlign: 'center', margin: 0 }}>Sign in</h1>`,
      ...body,
      `      </div>`,
      `    </main>`,
      `  )`,
      `}`,
    ].join('\n')
  }

  // themed — modern gets a split layout, others get centered card
  if (themeVariant === 'modern') {
    return [
      ...imports,
      '',
      `// src/app/login/page.tsx — edit freely`,
      `export default function LoginPage() {`,
      `  return (`,
      `    <main className="sedim-auth-page" style={{ display: 'flex', minHeight: '100vh' }}>`,
      `      {/* Left panel — form */}`,
      `      <div style={{ flex: '0 0 480px', display: 'flex', flexDirection: 'column', justifyContent: 'center', padding: '3rem', gap: '2rem' }}>`,
      `        <div>`,
      `          <h1 style={{ fontSize: '2rem', fontWeight: 700, color: 'var(--auth-fg)', margin: '0 0 0.375rem' }}>Welcome back</h1>`,
      `          <p style={{ color: 'var(--auth-muted)', fontSize: '0.9375rem', margin: 0 }}>Sign in to continue</p>`,
      `        </div>`,
      `        <div className="sedim-auth-card" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>`,
      ...body.map(l => '  ' + l),
      `        </div>`,
      `      </div>`,
      `      {/* Right panel — decorative, replace with your own image */}`,
      `      <div style={{ flex: 1, background: 'linear-gradient(135deg, #1e1b4b 0%, #4c1d95 50%, #7c3aed 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>`,
      `        <div style={{ width: 120, height: 120, borderRadius: '50%', background: 'rgba(255,255,255,0.05)', backdropFilter: 'blur(20px)', border: '1px solid rgba(255,255,255,0.1)' }} />`,
      `      </div>`,
      `    </main>`,
      `  )`,
      `}`,
    ].join('\n')
  }

  // minimal / colorful — centered card
  return [
    ...imports,
    '',
    `// src/app/login/page.tsx — edit freely`,
    `export default function LoginPage() {`,
    `  return (`,
    `    <main className="sedim-auth-page" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '2rem' }}>`,
    `      <div className="sedim-auth-card" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>`,
    `        <div style={{ textAlign: 'center', marginBottom: '0.25rem' }}>`,
    `          <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: 'var(--auth-fg)', margin: '0 0 0.25rem' }}>Welcome back</h1>`,
    `          <p style={{ color: 'var(--auth-muted)', fontSize: '0.875rem', margin: 0 }}>Sign in to continue</p>`,
    `        </div>`,
    ...body,
    `      </div>`,
    `    </main>`,
    `  )`,
    `}`,
  ].join('\n')
}

function buildSignupPage(features: string[]): string {
  const hasPassword = features.includes('email-password')
  const oauthProviders = features
    .filter(f => f.startsWith('oauth-'))
    .map(f => f.replace('oauth-', ''))
  const hasOAuth = oauthProviders.length > 0
  const isThemed = features.includes('themed')
  const themeVariant = features.find(f => ['modern', 'minimal', 'colorful'].includes(f)) ?? 'modern'

  const borderColor = isThemed ? 'var(--auth-border)' : '#e5e7eb'
  const mutedColor = isThemed ? 'var(--auth-muted)' : '#6b7280'
  const fgColor = isThemed ? 'var(--auth-fg)' : 'inherit'

  const imports: string[] = ["'use client'", '']
  if (hasPassword) imports.push(`import { SignupForm } from '@/sedim/auth/ui/SignupForm'`)
  if (hasOAuth) imports.push(`import { OAuthButton } from '@/sedim/auth/ui/OAuthButton'`)

  const divider = [
    `      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>`,
    `        <hr style={{ flex: 1, border: 'none', borderTop: '1px solid ${borderColor}', margin: 0 }} />`,
    `        <span style={{ color: '${mutedColor}', fontSize: '0.7rem', textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 500 }}>or</span>`,
    `        <hr style={{ flex: 1, border: 'none', borderTop: '1px solid ${borderColor}', margin: 0 }} />`,
    `      </div>`,
  ].join('\n')

  const body: string[] = []
  if (hasOAuth) {
    body.push(`      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.625rem' }}>`)
    for (const p of oauthProviders) body.push(`        <OAuthButton provider="${p}" />`)
    body.push(`      </div>`)
  }
  if (hasOAuth && hasPassword) body.push(divider)
  if (hasPassword) body.push(`      <SignupForm redirectTo="/dashboard" />`)
  body.push(
    `      <p style={{ textAlign: 'center', fontSize: '0.8125rem', color: '${mutedColor}', margin: 0 }}>`,
  )
  body.push(
    `        Already have an account?{' '}<a href="/login" style={{ color: '${fgColor}', fontWeight: 600, textDecoration: 'none' }}>Sign in</a>`,
  )
  body.push(`      </p>`)

  if (!isThemed) {
    return [
      ...imports,
      '',
      `export default function SignupPage() {`,
      `  return (`,
      `    <main style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', padding: '2rem' }}>`,
      `      <div style={{ width: '100%', maxWidth: '24rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>`,
      `        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, textAlign: 'center', margin: 0 }}>Create account</h1>`,
      ...body,
      `      </div>`,
      `    </main>`,
      `  )`,
      `}`,
    ].join('\n')
  }

  if (themeVariant === 'modern') {
    return [
      ...imports,
      '',
      `export default function SignupPage() {`,
      `  return (`,
      `    <main className="sedim-auth-page" style={{ display: 'flex', minHeight: '100vh' }}>`,
      `      <div style={{ flex: '0 0 480px', display: 'flex', flexDirection: 'column', justifyContent: 'center', padding: '3rem', gap: '2rem' }}>`,
      `        <div>`,
      `          <h1 style={{ fontSize: '2rem', fontWeight: 700, color: 'var(--auth-fg)', margin: '0 0 0.375rem' }}>Create account</h1>`,
      `          <p style={{ color: 'var(--auth-muted)', fontSize: '0.9375rem', margin: 0 }}>Get started for free</p>`,
      `        </div>`,
      `        <div className="sedim-auth-card" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>`,
      ...body.map(l => '  ' + l),
      `        </div>`,
      `      </div>`,
      `      <div style={{ flex: 1, background: 'linear-gradient(135deg, #1e1b4b 0%, #4c1d95 50%, #7c3aed 100%)' }} />`,
      `    </main>`,
      `  )`,
      `}`,
    ].join('\n')
  }

  return [
    ...imports,
    '',
    `export default function SignupPage() {`,
    `  return (`,
    `    <main className="sedim-auth-page" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '2rem' }}>`,
    `      <div className="sedim-auth-card" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>`,
    `        <div style={{ textAlign: 'center', marginBottom: '0.25rem' }}>`,
    `          <h1 style={{ fontSize: '1.5rem', fontWeight: 700, color: 'var(--auth-fg)', margin: '0 0 0.25rem' }}>Create account</h1>`,
    `          <p style={{ color: 'var(--auth-muted)', fontSize: '0.875rem', margin: 0 }}>Get started for free</p>`,
    `        </div>`,
    ...body,
    `      </div>`,
    `    </main>`,
    `  )`,
    `}`,
  ].join('\n')
}

function buildForgotPage(features: string[] = []): string {
  const isThemed = features.includes('themed')
  const themeVariant = features.find(f => ['modern', 'minimal', 'colorful'].includes(f)) ?? 'modern'
  const mutedColor = isThemed ? 'var(--auth-muted)' : '#6b7280'
  const fgColor = isThemed ? 'var(--auth-fg)' : '#6b7280'

  const inner = [
    `        <div style={{ textAlign: 'center' }}>`,
    `          <h1 style={{ fontSize: '1.5rem', fontWeight: 700, margin: '0 0 0.25rem' }}>Reset password</h1>`,
    `          <p style={{ fontSize: '0.875rem', color: '${mutedColor}', margin: 0 }}>Enter your email and we'll send a reset link.</p>`,
    `        </div>`,
    `        <ForgotPasswordForm />`,
    `        <p style={{ textAlign: 'center', fontSize: '0.8125rem', margin: 0 }}>`,
    `          <a href="/login" style={{ color: '${fgColor}', textDecoration: 'none', fontWeight: 500 }}>Back to sign in</a>`,
    `        </p>`,
  ].join('\n')

  if (!isThemed || themeVariant === 'modern') {
    const wrapper = isThemed
      ? `    <main className="sedim-auth-page" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '2rem' }}>`
      : `    <main style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', padding: '2rem' }}>`
    const card = isThemed
      ? `      <div className="sedim-auth-card" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>`
      : `      <div style={{ width: '100%', maxWidth: '24rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>`
    return [
      `'use client'`,
      ``,
      `import { ForgotPasswordForm } from '@/sedim/auth/ui/ForgotPasswordForm'`,
      ``,
      `export default function ForgotPasswordPage() {`,
      `  return (`,
      wrapper,
      card,
      inner,
      `      </div>`,
      `    </main>`,
      `  )`,
      `}`,
    ].join('\n')
  }

  return [
    `'use client'`,
    ``,
    `import { ForgotPasswordForm } from '@/sedim/auth/ui/ForgotPasswordForm'`,
    ``,
    `export default function ForgotPasswordPage() {`,
    `  return (`,
    `    <main className="sedim-auth-page" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '2rem' }}>`,
    `      <div className="sedim-auth-card" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>`,
    inner,
    `      </div>`,
    `    </main>`,
    `  )`,
    `}`,
  ].join('\n')
}

function buildResetPage(features: string[] = []): string {
  const isThemed = features.includes('themed')
  const wrapper = isThemed
    ? `    <main className="sedim-auth-page" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '2rem' }}>`
    : `    <main style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', padding: '2rem' }}>`
  const card = isThemed
    ? `      <div className="sedim-auth-card" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>`
    : `      <div style={{ width: '100%', maxWidth: '24rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>`

  return [
    `'use client'`,
    ``,
    `import { ResetPasswordForm } from '@/sedim/auth/ui/ResetPasswordForm'`,
    ``,
    `// The token is read from the URL query param automatically by ResetPasswordForm.`,
    `export default function ResetPasswordPage() {`,
    `  return (`,
    wrapper,
    card,
    `        <h1 style={{ fontSize: '1.5rem', fontWeight: 700, textAlign: 'center', margin: 0 }}>Set new password</h1>`,
    `        <ResetPasswordForm redirectTo="/login" />`,
    `      </div>`,
    `    </main>`,
    `  )`,
    `}`,
  ].join('\n')
}

// ── API base path builder ────────────────────────────────────────
// Determines the API base path for the auth-client.ts template.
// Next.js: /api/auth (uses NEXT_PUBLIC_API_URL env var)
// Express/Hono: /auth (uses VITE_API_URL env var)

function buildApiBasePath(ctx: DetectedContext): string {
  if (ctx.framework.value === 'nextjs') {
    return '/api/auth'
  }
  return '/auth'
}

// ── DB client file generator ──────────────────────────────────
// Generates src/db/index.ts wired to the correct driver.
// Detects the driver from the project's package.json dependencies.
// The user just needs to set DATABASE_URL in .env — nothing else.

function buildDbClientFile(ctx: DetectedContext): string {
  const db = ctx.db.value

  // detect specific driver from evidence strings — the detector records
  // which package it found as evidence, e.g. '"@neondatabase/serverless" in dependencies'
  const evidence = ctx.db.evidence?.join(' ') ?? ''

  if (db === 'postgres') {
    if (evidence.includes('@neondatabase/serverless')) {
      return [
        `// src/db/index.ts`,
        `// Drizzle client — Neon serverless postgres`,
        `// Generated by sedim. Edit freely.`,
        `import { neon } from '@neondatabase/serverless'`,
        `import { drizzle } from 'drizzle-orm/neon-http'`,
        ``,
        `const sql = neon(process.env['DATABASE_URL']!)`,
        `export const db = drizzle(sql)`,
      ].join('\n')
    }
    if (evidence.includes('@vercel/postgres')) {
      return [
        `// src/db/index.ts`,
        `// Drizzle client — Vercel postgres`,
        `import { sql } from '@vercel/postgres'`,
        `import { drizzle } from 'drizzle-orm/vercel-postgres'`,
        ``,
        `export const db = drizzle(sql)`,
      ].join('\n')
    }
    // generic pg fallback
    return [
      `// src/db/index.ts`,
      `// Drizzle client — node-postgres`,
      `import { Pool } from 'pg'`,
      `import { drizzle } from 'drizzle-orm/node-postgres'`,
      ``,
      `const pool = new Pool({ connectionString: process.env['DATABASE_URL']! })`,
      `export const db = drizzle(pool)`,
    ].join('\n')
  }

  if (db === 'mysql') {
    if (evidence.includes('@planetscale/database')) {
      return [
        `// src/db/index.ts`,
        `// Drizzle client — PlanetScale`,
        `import { connect } from '@planetscale/database'`,
        `import { drizzle } from 'drizzle-orm/planetscale-serverless'`,
        ``,
        `const connection = connect({ url: process.env['DATABASE_URL']! })`,
        `export const db = drizzle(connection)`,
      ].join('\n')
    }
    return [
      `// src/db/index.ts`,
      `// Drizzle client — mysql2`,
      `import mysql from 'mysql2/promise'`,
      `import { drizzle } from 'drizzle-orm/mysql2'`,
      ``,
      `const connection = await mysql.createConnection(process.env['DATABASE_URL']!)`,
      `export const db = drizzle(connection)`,
    ].join('\n')
  }

  if (db === 'sqlite') {
    if (evidence.includes('@libsql/client')) {
      return [
        `// src/db/index.ts`,
        `// Drizzle client — Turso / libSQL`,
        `import { createClient } from '@libsql/client'`,
        `import { drizzle } from 'drizzle-orm/libsql'`,
        ``,
        `const client = createClient({ url: process.env['DATABASE_URL']! })`,
        `export const db = drizzle(client)`,
      ].join('\n')
    }
    return [
      `// src/db/index.ts`,
      `// Drizzle client — better-sqlite3`,
      `import Database from 'better-sqlite3'`,
      `import { drizzle } from 'drizzle-orm/better-sqlite3'`,
      ``,
      `const sqlite = new Database(process.env['DATABASE_URL'] ?? 'local.db')`,
      `export const db = drizzle(sqlite)`,
    ].join('\n')
  }

  // unknown — generic stub with a comment
  return [
    `// src/db/index.ts`,
    `// Drizzle client — configure this for your database driver`,
    `// See: https://orm.drizzle.team/docs/get-started`,
    `import { drizzle } from 'drizzle-orm/node-postgres'`,
    ``,
    `// Replace with your actual driver setup`,
    `export const db = drizzle(process.env['DATABASE_URL']!)`,
  ].join('\n')
}
