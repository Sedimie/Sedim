// Runs the race: the same agent, model and task, building login, chat and product rules with and without Sedim.
// Usage: node run.mjs <work dir outside this repo> <runs per side> [model]
// Agents run in parallel. Grading comes after, one app at a time, because one attack measures reply times.
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { codex } from './codex.mjs'

const here = import.meta.dirname, repo = path.resolve(here, '../..')
const [work, runs, model = 'sonnet', only] = process.argv.slice(2)
const CLI = process.env.SEDIM_CLI // a packed @sedim/cli
const PARALLEL = Number(process.env.PARALLEL ?? 5)
const BUDGET_USD = '8'
const PRODUCT = (process.env.PRODUCT ??= 'support')
const CODEX = model.startsWith('gpt')
const ADD = '`npx sedim add auth chat --with email-password,totp,headless`'
// every product is asked for in its own words
const [TASK, WITH_SEDIM] = {
  support: ['Read SPEC.md in this folder and build it.', ` Use Sedim for login and chat: run ${ADD} first, and work from the guides it prints. Leave Sedim's own files closed unless a test fails.`],
  market: ['SPEC.md is a message from our founder. Please build the backend it describes in this folder.', ` Take login and chat from Sedim. Start with ${ADD} and follow the guides it prints. You should not need to open Sedim's own files unless a test fails.`],
  school: ['Implement all requirements in SPEC.md in this project.', ` Login and chat come from Sedim: install them first with ${ADD}, then work from the printed guides, without opening Sedim's own files unless a test fails.`],
}[PRODUCT]
const STAMPED = process.env.STAMPED ?? WITH_SEDIM
// enough to install, build, run and test the app, and nothing that reaches other processes
const TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash(npm *)', 'Bash(npx *)', 'Bash(node *)', 'Bash(curl *)', 'Bash(ls *)', 'Bash(cat *)', 'Bash(rm *)', 'Bash(sleep *)', 'Bash(kill *)', 'Bash(PORT=*)', 'Bash(DATABASE_URL=*)']

const sh = (cmd, args, cwd) => { const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}\n${r.stderr}${r.stdout}`) }

const jobs = []
for (let i = 1; i <= Number(runs); i++) for (const side of only ? [only] : ['raw', 'sedim']) {
  const dir = path.join(work, `${side}-${i}`)
  if (existsSync(dir)) throw new Error(`${dir} exists`)
  mkdirSync(dir, { recursive: true })
  cpSync(path.join(here, 'starter'), dir, { recursive: true })
  cpSync(path.join(here, 'products', PRODUCT, 'SPEC.md'), path.join(dir, 'SPEC.md'))
  sh('npm', ['install', '--no-audit', '--no-fund', ...(side === 'sedim' ? [CLI] : [])], dir)
  jobs.push({ side, dir, name: `${side}-${i}` })
}

// a clean agent: none of the parent session's settings, plugins, instructions or variables
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE/.test(k)))
const finished = job => {
  // an agent that was cut off says nothing about cost or quality
  if (job.agent.is_error || job.agent.subtype !== 'success' || job.agent.stop_reason !== 'end_turn') { console.log(job.name, 'CUT OFF:', job.agent.result?.slice(0, 200)); job.cutOff = true }
  console.log(job.name, 'agent done', (job.agent.duration_ms / 60000).toFixed(1), 'min', job.agent.total_cost_usd?.toFixed(3) ?? JSON.stringify(job.agent.usage), job.agent.subtype ?? job.agent.error)
}
const agent = job => CODEX ? codex({ dir: job.dir, task: TASK + (job.side === 'sedim' ? STAMPED : ''), model, work, env }).then(result => { job.agent = result; finished(job) }) : new Promise(resolve => {
  const child = spawn('claude', ['-p', TASK + (job.side === 'sedim' ? STAMPED : ''), '--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--model', model, ...(process.env.EFFORT ? ['--effort', process.env.EFFORT] : []),
    '--permission-mode', 'acceptEdits', '--max-budget-usd', BUDGET_USD, '--output-format', 'stream-json', '--verbose', '--allowedTools', ...TOOLS], { cwd: job.dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = ''
  const started = Date.now()
  child.stdout.on('data', d => (out += d)); child.stderr.on('data', d => (err += d))
  child.on('close', () => {
    writeFileSync(path.join(work, `${job.name}.log.jsonl`), out)
    job.agent = out.trim().split('\n').map(l => { try { return JSON.parse(l) } catch { return {} } }).findLast(e => e.type === 'result') ?? { error: err.slice(-500) }
    // the agent's own figure starts again when it wakes up for a finished background command
    job.agent.duration_ms = Date.now() - started
    finished(job)
    resolve()
  })
})
const queue = [...jobs]
await Promise.all(Array.from({ length: PARALLEL }, async () => { while (queue.length) await agent(queue.shift()) }))

if (jobs.some(j => j.cutOff)) process.exit(1)
for (const job of jobs) {
  spawnSync('node', [path.join(here, 'grade.mjs'), job.dir, path.join(work, `${job.name}.grade.json`)], { stdio: 'inherit', timeout: 600000 })
  const g = JSON.parse(readFileSync(path.join(work, `${job.name}.grade.json`), 'utf8')), a = job.agent
  console.log(job.name, JSON.stringify(g.score))
  job.result = { run: job.name, model: Object.keys(a.modelUsage ?? {}).join('+'), ended: a.subtype, minutes: +(a.duration_ms / 60000).toFixed(1), turns: a.num_turns, usd: a.total_cost_usd && +a.total_cost_usd.toFixed(3), usage: a.usage && { fresh: a.usage.input_tokens + a.usage.cache_creation_input_tokens, cached: a.usage.cache_read_input_tokens, output: a.usage.output_tokens },
    outputTokens: a.usage?.output_tokens, allTokens: a.usage && a.usage.input_tokens + a.usage.output_tokens + a.usage.cache_read_input_tokens + a.usage.cache_creation_input_tokens, ...g, project: undefined }
}
writeFileSync(path.join(work, 'results.json'), `${JSON.stringify(jobs.map(j => j.result), null, 1)}\n`)
