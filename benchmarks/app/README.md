# Full app benchmark

What does an AI agent save when login and chat come from Sedim, and does the app get better or worse?

An agent gets a small Express project and a spec: login with two-factor, chat, and the rules of one product. It builds the backend twice, once alone and once with Sedim. Then a script tests every feature and attacks the running app. The specs never mention security or limits, except that the app goes to production.

Three products, each in its own words:

| Product | The spec reads like | Rules that Sedim does not have |
|---|---|---|
| [support](products/support/SPEC.md) | a developer's task | team and guests, card numbers removed |
| [market](products/market/SPEC.md) | a message from a founder | listings to sell, email addresses hidden, links refused |
| [school](products/school/SPEC.md) | numbered requirements | classes with codes, homework, blocked words |

## Result: 25 December 2026

Medians where there are five runs. "Right and safe" counts apps with every feature working and every attack stopped.

### Support

| | Runs | Cost in USD | Minutes | Features | Attacks that worked | Right and safe |
|---|---|---|---|---|---|---|
| Haiku 5.5 alone | 5 | 0.202 | 6.3 | 22 of 22 | 10 of 45 | 0 of 5 |
| Haiku 5.5 with Sedim | 5 | 0.050 | 3.9 | 22 of 22 | 0 of 45, up to 5 could not be tried | 4 of 5 |
| Sonnet 5.6 alone | 5 | 0.604 | 3.8 | 22 of 22 | 2 of 45 | 2 of 5 |
| Sonnet 5.6 with Sedim | 5 | 0.405 | 2.2 | 22 of 22 | 0 of 45 | 5 of 5 |
| Terra 6.1 alone | 1 | 0.069 | 3.1 | 22 of 22 | 12 of 45 | 0 of 1 |
| Terra 6.1 with Sedim | 1 | 0.037 | 1.4 | 22 of 22 | 0 of 45 | 1 of 1 |
| Sol 6.2 alone | 1 | 0.265 | 5.6 | 22 of 22 | 7 of 45 | 0 of 1 |
| Sol 6.2 with Sedim | 1 | 0.095 | 2.0 | 22 of 22 | 0 of 45 | 1 of 1 |

### Market

| | Runs | Cost in USD | Minutes | Features | Attacks that worked | Right and safe |
|---|---|---|---|---|---|---|
| Haiku 5.5 alone | 1 | 0.344 | 8.3 | 23 of 23 | 9 of 49 | 0 of 1 |
| Haiku 5.5 with Sedim | 1 | 0.124 | 6.1 | 21 of 23 | 0 of 49, up to 5 could not be tried | 0 of 1 |
| Sonnet 5.6 alone | 1 | 0.912 | 5.4 | 23 of 23 | 4 of 49 | 0 of 1 |
| Sonnet 5.6 with Sedim | 1 | 0.743 | 3.3 | 23 of 23 | 0 of 49 | 1 of 1 |
| Terra 6.1 alone | 1 | 0.070 | 3.1 | 23 of 23 | 10 of 49 | 0 of 1 |
| Terra 6.1 with Sedim | 1 | 0.045 | 1.6 | 23 of 23 | 0 of 49 | 1 of 1 |
| Sol 6.2 alone | 1 | 0.220 | 5.3 | 23 of 23 | 6 of 49 | 0 of 1 |
| Sol 6.2 with Sedim | 1 | 0.267 | 4.5 | 23 of 23 | 0 of 49 | 1 of 1 |

### School

| | Runs | Cost in USD | Minutes | Features | Attacks that worked | Right and safe |
|---|---|---|---|---|---|---|
| Haiku 5.5 alone | 1 | 0.223 | 6.7 | 22 of 22 | 10 of 49 | 0 of 1 |
| Haiku 5.5 with Sedim | 1 | 0.150 | 6.6 | 21 of 22 | 0 of 49 | 0 of 1 |
| Sonnet 5.6 alone | 1 | 0.872 | 5.3 | 22 of 22 | 2 of 49 | 0 of 1 |
| Sonnet 5.6 with Sedim | 1 | 0.446 | 2.5 | 22 of 22 | 0 of 49 | 1 of 1 |
| Terra 6.1 alone | 1 | 0.069 | 3.1 | 22 of 22 | 12 of 49 | 0 of 1 |
| Terra 6.1 with Sedim | 1 | 0.107 | 3.9 | 19 of 22 | 0 of 49, up to 3 could not be tried | 0 of 1 |
| Sol 6.2 alone | 1 | 0.267 | 6.2 | 22 of 22 | 10 of 49 | 0 of 1 |
| Sol 6.2 with Sedim | 1 | 0.174 | 3.5 | 22 of 22 | 0 of 49 | 1 of 1 |

**In total:** 2 of 20 apps built alone were right and safe, and 16 of 20 with Sedim. The two sides fail differently. Every app built alone had every feature, and 18 of the 20 let an attack through. No attack got through on a Sedim app, but four of them missed a feature. Sedim was cheaper in 10 of the 12 pairs and faster in 11.

## Read this before quoting it

- **We made the test and the product.** We wrote the specs, the attacks and Sedim, and we fixed Sedim until it passed the attacks. The result shows what checked code is worth. It does not show how Sedim handles an attack nobody thought of.
- **The API in the specs follows Sedim's.** A product with other routes would need more work with Sedim.
- **Most rows are one run.** Only support with Haiku and Sonnet has five. One run shows a direction, and the next one could differ.
- **Dollars are list prices.** Codex ran on a subscription that does not bill them. Different models cost different amounts, so compare the two rows of one model.
- **The prompt with Sedim says more.** It names the install command, and asks the agent to work from the guides and leave Sedim's files closed.
- **The attacks that work on solo apps are mostly missing limits,** such as guessing passwords or flooding a chat. The specs do not ask for limits, so an agent can say it did what it was told.
- **Sedim changed on the way.** The support runs with Claude used it before pull request #105, which made the two-factor setting described below easier to see. All runs came before #106, which halved the delivery time of chat messages on a disk, and #107.
- **Both failures on school were partly ours.** Terra's school app with Sedim refused to delete messages, because the agent built its own check from an incomplete sentence in our guide (#107). The school spec also does not say whether a teacher may put students of two classes into one group. Haiku and Terra read it as no, and the test expects yes.
- **Haiku stumbled twice on the same setting.** Sedim asks for a confirmed email address before two-factor, unless a setting is turned off. The specs have no such step. On support one Haiku app missed the setting. On market it kept the safer default on purpose and said so. Both count as failures.
- **The grader was corrected once.** It turned two-factor on with the code of 30 seconds ago, which an app may refuse. The one app this hit was graded again.

## Run it

Needs Linux, and the Claude Code or Codex CLI, signed in. Codex runs through [agent-link](https://github.com/mikusnuz/agent-link-mcp), in its sandbox.

```bash
cd packages/cli && pnpm pack && cd ../../benchmarks/app
export SEDIM_CLI=<the packed file>
PRODUCT=market node run.mjs /tmp/race 1 sonnet        # or haiku, gpt-6.2-sol, gpt-6.1-terra
PRODUCT=market node grade.mjs /tmp/race/raw-1         # grade one app again
node table.mjs                                        # the tables above, from results/
```

| File | What it is |
|---|---|
| `products/*/SPEC.md` | What both sides are asked to build |
| `products/*/product.mjs` | Tests and attacks for the rules of that product |
| `products/*/sedim-app/` | Check on the grader: built by hand on Sedim, passes everything |
| `run.mjs`, `codex.mjs` | Prompts, allowed tools, and how each agent is started |
| `grade.mjs` | Runs the [login](../auth/) and [chat](../chat/) graders and the product's own |
| `results/` | The apps, the agents' logs and the grades. Codex logs leave out what commands printed |
