// Copies a finished race into results: the apps, the agents' logs and the grades.
// Usage: node publish.mjs <work folder> <app | auth | chat> <name>
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

const [work, kind, name] = process.argv.slice(2)
const out = path.join(import.meta.dirname, kind, 'results', name)
mkdirSync(path.join(out, 'logs'), { recursive: true })
const skip = /^(node_modules|package-lock\.json|SPEC\.md|\.env.*|dist|.*\.(db|db-wal|db-shm|sqlite|log|jsonl|bak|tgz))$/
const clean = text => text.replaceAll(path.resolve(work), '/race').replaceAll(os.homedir(), '/home/user')
  .replace(/\/tmp\/claude-\d+\/[\w/-]*/g, '/tmp/scratch').replaceAll(os.userInfo().username + '@', 'user@')

for (const run of readdirSync(work).filter(f => /^(raw|sedim)-\d+$/.test(f))) {
  cpSync(path.join(work, run), path.join(out, 'builds', run), { recursive: true, filter: file => !skip.test(path.basename(file)) })
  writeFileSync(path.join(out, 'logs', `${run}.jsonl.gz`), gzipSync(clean(readFileSync(path.join(work, `${run}.log.jsonl`), 'utf8'))))
}
writeFileSync(path.join(out, 'results.json'), clean(readFileSync(path.join(work, 'results.json'), 'utf8')))
