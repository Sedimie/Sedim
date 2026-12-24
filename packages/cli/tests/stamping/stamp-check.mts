// Stamps auth from this checkout into fresh projects, installs its packages and type checks them.
// Usage: pnpm test:stamp-check [nextjs|express|hono ...]   (needs network for npm install)
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile as write } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createAuthPlanConfig } from '../../../auth/src/plan-config'
import { detect } from '../../src/detector/index'
import { buildPlan } from '../../src/thinker/index'
import { writeFile } from '../../src/writer/write-file'

const run = promisify(execFile)
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const features = ['email-password', 'magic-link', 'oauth-google', 'oauth-github', 'totp', 'headless', 'rbac', 'session-cookie']

async function makeProject(stack: string, dir: string): Promise<void> {
  if (stack === 'nextjs') {
    await cp(path.join(repo, 'apps/playground/nextjs-drizzle-ts'), dir, {
      recursive: true,
      filter: from => !/node_modules|\.next|package-lock/.test(path.relative(repo, from)),
    })
    return
  }
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'stamp-check',
      private: true,
      type: 'module',
      dependencies: { [stack]: stack === 'express' ? '^5.2.1' : '^4.12.0', 'drizzle-orm': '^0.45.2', '@libsql/client': '^0.15.0' },
      devDependencies: { typescript: '^5.9.0', '@types/node': '^22.0.0', ...(stack === 'express' && { '@types/express': '^5.0.6' }) },
    }),
    'tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', types: ['node'], strict: true, skipLibCheck: true, noEmit: true, esModuleInterop: true },
      include: ['src'],
    }),
    'src/db/index.ts': "import { drizzle } from 'drizzle-orm/libsql'\n\nexport const db = drizzle('file:app.db')\n",
  }
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true })
    await write(path.join(dir, name), content)
  }
}

async function check(stack: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `sedim-${stack}-`))
  try {
    await makeProject(stack, dir)
    const ctx = await detect(dir)
    if (ctx.framework.value !== stack) throw new Error(`detected ${ctx.framework.value}, not ${stack}`)
    const plan = await buildPlan(ctx, createAuthPlanConfig(ctx, features as never), features)
    for (const file of plan.filesToCreate) await writeFile(dir, file)
    const pkgPath = path.join(dir, 'package.json')
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
    for (const dep of [...plan.dependenciesToInstall, ...plan.devDependenciesToInstall]) {
      const at = dep.lastIndexOf('@')
      const [name, version] = at > 0 ? [dep.slice(0, at), dep.slice(at + 1)] : [dep, 'latest']
      if (!pkg.devDependencies?.[name]) pkg.dependencies[name] ??= version
    }
    await write(pkgPath, JSON.stringify(pkg))
    await run('npm', ['install', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', '--prefer-offline'], { cwd: dir })
    await run('npx', ['tsc', '--noEmit'], { cwd: dir })
    return `${stack}: ${plan.filesToCreate.length} files, compiles`
  } catch (err) {
    process.exitCode = 1
    const { stdout, message } = err as { stdout?: string; message: string }
    return `${stack}: FAILED\n${stdout || message}`
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const wanted = process.argv.slice(2)
const stacks = wanted.length > 0 ? wanted : ['nextjs', 'express', 'hono']
for (const line of await Promise.all(stacks.map(check))) console.log(line)
