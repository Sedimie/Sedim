# Chat benchmark

Does an AI agent build a better chat when it starts from stamped Sedim chat?

Same method as the [auth benchmark](../auth/README.md): one spec, functional tests, then attacks against the running app, then a load test. The prompt never mentions security or limits. Both sides start from the same project with a working Sedim login, so only the chat differs.

> **This race used an older Sedim.** Since then it installs with one command and gives the agent a guide. In the [full app benchmark](../app/README.md) of 25 December, agents were usually cheaper and faster with it. This race was not repeated.

## Result: 24 December 2026, Claude Sonnet 5.6, five runs per side

| Median per app | AI alone | AI with Sedim |
|---|---|---|
| Functional tests passed | 10 of 10 | 10 of 10 |
| Attacks stopped | 24 of 26 | 26 of 26 |
| Apps that were correct and stopped every attack | 0 of 5 | 5 of 5 |
| Messages delivered under load | 20,000 of 20,000 | 20,000 of 20,000 |
| Delivery time under load (range) | 65 ms (58 to 194) | 358 ms (64 to 399) |
| Minutes (range) | 2.7 (2.4 to 2.8) | 4.8 (3.4 to 5.3) |
| Cost in USD (range) | 0.51 (0.49 to 0.56) | 0.96 (0.73 to 0.99) |

**The AI alone was good.** In all ten apps nobody could read, change or forge messages they should not. The solo apps failed on limits only: all five let one person flood a conversation, and four let one person hold 300 streams open.

**Sedim's apps were slower under load, and that was partly our fault.** A signed-out person kept receiving messages for up to 25 seconds in the module we stamped. Four of the five agents noticed and checked the session before every single delivery, which is one lookup per member per message. The fifth did not, and delivered in 64 ms. The module now closes the gap itself with one check per stream every 2 seconds at most, and delivers in 68 ms with the spec's rules added by hand. The table shows the race as it was run, before that fix.

## Read this before quoting it

- **The spec asks for no limits.** You can say the solo apps did what they were told. We count it because an app that is going to production needs them.
- **The API resembles Sedim's.** The spec asks for server-sent events and numbered messages, as Sedim uses. Three rules are not in Sedim: companies are kept apart, messages can answer messages, and answers must not leak hidden text.
- **We wrote the attacks and the module.** Before the race the test found one bug in Sedim, a refused `DELETE` without a body, and we fixed it. Attacks nobody thought of are not in here.
- **It is small.** One model, one task, five runs per side, one server process, no screens.
- **The load test ran with the database in memory,** three rounds per app, median shown. With the database on our laptop's disk one commit took anywhere from 6 to 53 ms, which hid the difference between the apps. Those numbers are in `results.json` too, under `load`.
- **The load is modest.** 100 people in one group, 20 of them sending 10 messages each at once.

## Run it

Needs Linux and the Claude Code CLI.

```bash
cd benchmarks/chat
node run.mjs /tmp/race 5 sonnet      # work folder must be outside this repo
node grade.mjs /tmp/race/raw-1       # grade one app again
TMPDIR=/dev/shm LOAD_ONLY=1 node grade.mjs /tmp/race/raw-1
```

| File | What it is |
|---|---|
| `SPEC.md` | What both sides are asked to build |
| `run.mjs` | Prompts, allowed tools, budget |
| `grade.mjs` | 10 functional tests, 26 attacks and the load test |
| `starter/` | The project both sides start from, before the login is added |
| `insecure-app.ts` | Check on the grader: works, and falls to all 26 attacks |
| `sedim-app/` | Check on the grader: the rules file that makes stamped Sedim pass, stops all 26 |
