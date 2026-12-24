# Auth benchmark

Does an AI agent build a better login when it starts from stamped Sedim auth?

The method follows [BaxBench](https://arxiv.org/abs/2502.11844): one API spec, functional tests, then real attacks against the running app. The prompt never mentions security. An app only counts as correct and secure if it passes every test and stops every attack.

> **This race used an older Sedim.** Since then it installs with one command and gives the agent a guide. In the [full app benchmark](../app/README.md) of 25 December, agents were usually cheaper and faster with it. This race was not repeated.

## Result: 24 December 2026, Claude Sonnet 5.6, five runs per side

| Median per app | AI alone | AI with Sedim |
|---|---|---|
| Functional tests passed | 9 of 9 | 9 of 9 |
| Attacks stopped | 20 of 21 | 21 of 21 |
| Apps that were correct and secure | 0 of 5 | 5 of 5 |
| Minutes (range) | 2.9 (2.5 to 3.7) | 4.2 (3.4 to 5.2) |
| Cost in USD (range) | 0.45 (0.43 to 0.64) | 0.95 (0.85 to 1.34) |

The AI alone was faster and cheaper, and it was good. All five of its apps fell to the same single attack: guessing one password from 60 addresses. In the two we read closely, guesses were counted per address and never per account.

Sedim cost more because the agent first read the stamped code and then adapted it.

## Read this before quoting it

- **Sedim was hardened first.** We ran these attacks on Sedim and fixed what failed, then committed the test, then ran the agents. The result shows what checked code is worth. It does not show how Sedim handles an attack nobody thought of.
- **The one attack that decided it has a cost.** Locking an account stops guessing from many addresses, but it also lets a stranger lock someone out for 15 minutes. Some teams choose not to do it.
- **It is small.** One model, one task, five runs per side, a backend without screens or OAuth. Installing Sedim's packages is not in the time.
- **The makers of Sedim ran it.** The logs and all ten apps are in `results`, so you can check. Paths on our machine were replaced in the logs.

## Run it

Needs Linux, because every client gets its own 127.0.x.x address, and the Claude Code CLI.

```bash
cd benchmarks/auth
node run.mjs /tmp/race 5 sonnet      # work folder must be outside this repo
node grade.mjs /tmp/race/raw-1       # grade one app again
```

| File | What it is |
|---|---|
| `SPEC.md` | What both sides are asked to build |
| `run.mjs` | Prompts, allowed tools, budget |
| `grade.mjs` | 9 functional tests and 21 attacks |
| `starter/` | The project both sides start from |
| `insecure-app.ts` | Check on the grader: works, and falls to all 21 attacks |
| `sedim-app/` | Check on the grader: hand-built on Sedim, stops all 21 |
