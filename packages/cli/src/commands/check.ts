import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { ensureProjectRoot } from '../shared/ensure-project'
import { exists } from '../shared/fs'

/** Runs the check.ts of every installed module. They belong to the project and run without the CLI too. */
export async function runCheck(): Promise<void> {
  const root = await ensureProjectRoot()
  const found: string[] = []
  for (const dir of ['src/sedim', 'sedim']) {
    if (!(await exists(path.join(root, dir)))) continue
    for (const module of await readdir(path.join(root, dir))) {
      const file = `${dir}/${module}/check.ts`
      if (await exists(path.join(root, file))) found.push(file)
    }
  }
  if (found.length === 0) {
    throw new Error(
      'No checks found. They come with `sedim add auth --with email-password` and with `sedim upgrade`.',
    )
  }
  // one after the other, because some frameworks cannot start the same app twice at once
  const args = ['tsx', '--test', '--test-concurrency=1', ...found]
  const code = await new Promise<number>((resolve, reject) => {
    spawn('npx', args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
      .on('error', reject)
      .on('exit', exit => resolve(exit ?? 1))
  })
  if (code !== 0) process.exitCode = code
}
