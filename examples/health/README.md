# Example module: health

The smallest complete Sedim module. It adds a `/health` route to an Express app.

| File | What it is | Where it lives in a real module |
| --- | --- | --- |
| `manifest.json` | Name, features and supported stacks | `registry/health/latest.json` |
| `src/plan-config.ts` | Decides which files and edits an install makes | `packages/health/src/plan-config.ts` |
| `src/health-check.ts` | The file users get | `packages/health/src/health-check.ts` |

`packages/cli/tests/thinker/example-module.test.ts` installs it into the Express playground.

Full contract: [Module authoring](../../apps/web/content/reference/module-authoring.md).
