// Prints the result tables of README.md from results/. Usage: node table.mjs
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const median = list => [...list].sort((a, b) => a - b)[list.length >> 1]
const models = { 'haiku-5.5': 'Haiku 5.5', 'sonnet-5.6': 'Sonnet 5.6', 'gpt-6.1-terra': 'Terra 6.1', 'gpt-6.2-sol': 'Sol 6.2' }
for (const product of ['support', 'market', 'school']) {
  console.log(`\n### ${product}\n\n| | Runs | Cost in USD | Minutes | Features | Attacks that worked | Right and safe |\n|---|---|---|---|---|---|---|`)
  for (const [id, name] of Object.entries(models)) {
    const file = path.join(import.meta.dirname, 'results', `2026-12-25-${product}-${id}`, 'results.json')
    if (!existsSync(file)) continue
    for (const [side, label] of [['raw', 'alone'], ['sedim', 'with Sedim']]) {
      const runs = JSON.parse(readFileSync(file, 'utf8')).filter(r => r.run.startsWith(side)), m = (get, digits) => median(runs.map(r => Number(get(r)))).toFixed(digits)
      const tests = Object.keys(runs[0].functional).length, untried = Math.max(...runs.map(r => r.score.notTried))
      console.log(`| ${name} ${label} | ${runs.length} | ${m(r => r.usd, 3)} | ${m(r => r.minutes, 1)} | ${m(r => r.score.functional.split('/')[0], 0)} of ${tests} | ${m(r => r.score.attacksWorked, 0)} of ${Object.keys(runs[0].attacks).length}${untried ? `, up to ${untried} could not be tried` : ''} | ${runs.filter(r => r.correctAndSecure).length} of ${runs.length} |`)
    }
  }
}
