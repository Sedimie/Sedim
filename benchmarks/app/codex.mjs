// Runs one task with Codex through the agent-link MCP server (npx agent-link-mcp), and reads what it used.
// Codex works in its sandbox: it can write to the project and use the network, and nothing else of the machine.
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'

const ARGS = ['exec', '--json', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'workspace-write',
  '-c', 'sandbox_workspace_write.network_access=true', '--web-search', 'disabled', '--no-subagents']

// USD per million tokens: fresh input, cached input, output. developers.openai.com/api/docs/pricing, 25 December 2026
const PRICE = { 'gpt-6.2-sol': [2, 0.1, 10], 'gpt-6.1-terra': [1, 0.05, 5] }

export async function codex({ dir, task, model, work, env }) {
  const log = path.join(work, `${path.basename(dir)}.log.jsonl`), home = path.join(work, '.link')
  mkdirSync(home, { recursive: true })
  // keeps Codex's events, which agent-link would drop. The npm cache moves, because the sandbox protects the usual one
  const command = path.join(home, 'codex.sh'), config = path.join(home, 'config.json')
  writeFileSync(command, `#!/bin/sh\nexport npm_config_cache="${process.env.NPM_CACHE ?? path.join(home, 'npm')}"\nexec codex "$@" > "${work}/$(basename "$PWD").log.jsonl"\n`); chmodSync(command, 0o755)
  writeFileSync(config, JSON.stringify({ agents: { codex: { command, args: ARGS } } }))

  const started = Date.now(), link = spawn('npx', ['agent-link-mcp'], { env: { ...env, AGENT_LINK_CONFIG: config }, stdio: ['pipe', 'pipe', 'inherit'] })
  const answers = new Map(), send = message => link.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  createInterface({ input: link.stdout }).on('line', line => { try { const m = JSON.parse(line); answers.get(m.id)?.(m) } catch { /* not a message */ } })
  const call = (id, method, params) => new Promise((resolve, reject) => { answers.set(id, resolve); link.on('close', () => reject(new Error('agent-link stopped'))); send({ id, method, params }) })
  await call(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'sedim-benchmark', version: '1' } })
  send({ method: 'notifications/initialized' })
  const answer = await call(2, 'tools/call', { name: 'spawn_agent', arguments: { agent: 'codex', task, cwd: dir, model, ...(process.env.EFFORT && { thinking: process.env.EFFORT }), timeoutMs: 1_800_000 } })
  link.removeAllListeners('close'); link.stdin.end(); link.kill()

  const events = existsSync(log) ? readFileSync(log, 'utf8').split('\n').flatMap(l => { try { return [JSON.parse(l)] } catch { return [] } }) : []
  const turns = events.filter(e => e.type === 'turn.completed'), sum = key => turns.reduce((n, e) => n + (e.usage?.[key] ?? 0), 0)
  const last = events.findLast(e => e.item?.type === 'agent_message')?.item.text ?? '', failed = events.find(e => e.type === 'turn.failed' || e.type === 'error')
  const done = turns.length > 0 && !answer.result?.isError && !last.includes('[QUESTION]')
  const fresh = sum('input_tokens') - sum('cached_input_tokens'), cached = sum('cached_input_tokens'), output = sum('output_tokens'), [a, b, c] = PRICE[model]
  return {
    total_cost_usd: (fresh * a + cached * b + output * c) / 1e6,
    subtype: done ? 'success' : 'failed', stop_reason: done ? 'end_turn' : null, result: failed ? JSON.stringify(failed) : done ? last : answer.result?.content?.[0]?.text ?? last, modelUsage: { [model]: 1 }, duration_ms: Date.now() - started,
    num_turns: events.filter(e => e.type === 'item.completed').length, usage: { input_tokens: fresh, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: output },
  }
}
