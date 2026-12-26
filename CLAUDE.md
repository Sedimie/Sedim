# Sedim — CLAUDE.md

This file is the canonical source of project context for Claude Code and any AI agent working in this repository. Read it before doing anything.

---

## What is Sedim?

Sedim is a **premium codegen library** — a CLI tool that stamps production-ready feature modules into your project. Unlike a dependency you `npm install`, Sedim's stamped code is **owned by you**: transparent, minimal, and fully editable after stamping.

**The goal:** Install a complete feature (like auth) in one command, own the generated code forever, and never be locked into a library's internals.

```
npm install -g @sedim/cli
sedim add auth   # → stamps auth into your project
```

---

## Project Structure

```
Sedim/
├── packages/
│   ├── auth/          @sedim/auth   — the auth module (v0.2.0)
│   ├── chat/          @sedim/chat   — the chat module, built on auth's users and sessions
│   ├── jobs/          @sedim/jobs   — background jobs, works alone
│   ├── notifications/ @sedim/notifications: inbox, email, push and preferences
│   ├── uploads/       @sedim/uploads: private files, in a folder or an S3 bucket
│   ├── payments/      @sedim/payments: subscriptions with Stripe, test mode only
│   ├── cli/           @sedim/cli    — the Sedim CLI engine (v1.0.0)
│   └── core/          @sedim/core   — shared types used by both
├── apps/
│   └── playground/    — fixture apps for testing stamping
│       ├── nextjs-drizzle-ts/       Next.js + Drizzle + TypeScript
│       ├── express-prisma-ts/        Express + Prisma + TypeScript
│       ├── hono-no-orm-js/           Hono + plain JS, no ORM
│       └── nextjs-existing-auth/     Next.js with existing next-auth
├── registry/
│   ├── chat/latest.json
│   ├── jobs/latest.json
│   ├── notifications/latest.json
│   ├── uploads/latest.json
│   ├── payments/latest.json
│   └── auth/latest.json             Module manifest (loaded by CLI thinker)
└── packages/cli/src/
    ├── commands/       8 commands: init, add, upgrade, check, continue, doctor, plan, diff
    ├── detector/       Stack detection (framework, ORM, language, DB)
    ├── thinker/        Planning engine (manifest → plan → file ops)
    ├── writer/         Plan executor (writes files, patches, injects)
    ├── config/         sedim.config.ts read/write/validate
    └── showbaby/       All UX: prompts, spinners, progress UI
```

---

## Stamping Philosophy

**Core rule: stamped files are owned by the user. They are not a black box.**

- Core logic files use `overwriteStrategy: 'skip'` — sedim never overwrites your customizations of stamped code
- User-facing files (config, pages) use `overwriteStrategy: 'ask'` — sedim asks before overwriting
- All stamped files land under `src/sedim/<module>/` — you can audit everything in one place
- The CLI is a **stamp generator**, not a runtime dependency. Once stamped, your project doesn't need `@sedim/cli` to run.

**Adding new features to an existing module:**
1. Edit the module's `plan-config.ts` (e.g., `packages/auth/src/plan-config.ts`)
2. Add a new file to `templates/` if needed
3. Add a new template to the plan config builder
4. Run `sedim add auth` in a playground fixture to test

---

## Auth Module Architecture

### Design Decisions

- **Session-based auth, NOT pure JWT.** The session token is a 40-char random string, SHA-256 hashed, stored as the session ID in the DB. httpOnly cookie holds the raw token. This gives full revocation capability.
- **PKCE required on all OAuth flows.** RFC 7636 S256 only. No "plain" method.
- **Rate limits live in `core/rate-limit.ts`** and are always stamped. `operations.ts` calls `take()` before the slow work, so parallel guesses cannot slip through.
- **RBAC/ABAC are middleware factories** exported from `operations.ts`. Users apply them in their own route files.
- **TOTP secrets encrypted at rest** using AES-256-GCM with a key derived from `AUTH_SECRET`.
- **Magic link is non-leaking** — always returns success to prevent email enumeration.

### Key Files

| File | Purpose |
|------|---------|
| `src/core/hash-password.ts` | Argon2id (64MB, 3 iterations, OWASP params) |
| `src/core/session.ts` | Session building + sliding-window validation |
| `src/core/generate-token.ts` | Session tokens, OTP tokens, backup codes, PKCE verifiers |
| `src/core/pkce.ts` | RFC 7636 PKCE — S256 code challenge |
| `src/core/totp.ts` | RFC 6238 TOTP (Google Authenticator compatible) |
| `src/core/totp-crypto.ts` | AES-256-GCM encryption for TOTP secrets |
| `src/core/rate-limit.ts` | Attempt limits. Counts live in `rate-limit-store.ts` (memory or Redis) |
| `src/core/rbac.ts` | Role definitions + hasPermission/requireRole helpers |
| `src/core/abac.ts` | Policy engine for attribute-based access control |
| `src/core/jwt.ts` | 15-minute JWTs for other services, handed out by the session |
| `src/core/oidc.ts` | OIDC discovery + id_token validation via jose |
| `src/core/email-transport.ts` | Multi-transport: nodemailer/resend/postmark/ses |
| `src/adapters/framework/operations.ts` | All auth operations: login, signup, OAuth, TOTP, etc. |
| `src/adapters/framework/nextjs.ts` | Next.js App Router handler factory |
| `src/adapters/framework/express.ts` | Express router |
| `src/adapters/framework/hono.ts` | Hono route registration |
| `src/adapters/framework/account.ts` | Password, email and account changes. Teams and passkeys hang on its route list, so all frameworks mount them |
| `src/adapters/framework/teams.ts` | Teams, roles and invitations |
| `src/adapters/framework/passkeys.ts` | Passkeys (WebAuthn) |
| `src/plan-config.ts` | Stamping rules for the auth module |

### Schema (auto-selected per feature)

| Feature | Tables |
|---------|--------|
| Base (always) | `users`, `sessions` |
| magic-link / password-reset | `otp_tokens` |
| oauth-* | `oauth_accounts` |
| totp | `totp_credentials`, `backup_codes` |
| teams | `teams`, `team_members`, `team_invites` |
| passkeys | `passkeys` |
| rbac, abac | `role` on `users` |

---

## Chat Module Architecture

- **Server-sent events plus POST, not WebSockets**, so one `Request -> Response` handler (`handler.ts`) serves every framework. `node.ts` bridges Express and Fastify.
- **The database is the source of truth.** Messages have a counter, `seq`, per conversation. The stream may lose events: the browser sees the gap and loads the rest.
- **`service.ts` holds every rule** (membership, limits, blocks) and knows no framework. `bus.ts` carries events: in memory, or Redis for several servers.
- **Tests** run on real SQLite and Postgres. `tests/stamping/chat-flow.ts` in the CLI package plays three people over HTTP against a running app.
- After changing `plan-config.ts`, run `pnpm --filter @sedim/chat build:plan`.

Routes, limits and known gaps: `apps/web/content/reference/chat/api.md`.

---

## Jobs Module Architecture

- **One table, no other service.** `engine.ts` holds every rule, `db.ts` one query file per ORM, `cron.ts` finds the next time of a schedule.
- **Taking a job raises `attempts`**, and every later change asks for that number. So a server that lost a job can no longer change it. While a job runs, `runAt` is the time until which its server has it, renewed as long as it works.
- **A schedule is one row** that moves on to its next time.
- **No transactions on SQLite and MongoDB.** One "database is locked" error leaves a local libSQL connection unable to commit, and the file stays locked.

## Notifications Module Architecture

- **`service.ts` holds every rule.** `send` stores the inbox rows first, with an id made from kind, key and person, so the same key arrives once. Then it makes tasks for emails and pushes, and `deliver` does one.
- **Only settings that someone changed are stored.** The rest comes from `kinds.ts`.
- **Push is one file for two modules**: `chat/push`, `chat/ui/push-client` and `chat/ui/push-sw.js` are stamped by chat and by notifications. A site can only have one service worker at `/push-sw.js`, so both must install the same one.
- After changing `plan-config.ts`, run `pnpm --filter @sedim/notifications build:plan`.

Routes, limits and known gaps: `apps/web/content/reference/notifications/api.md`.

---

## Uploads Module Architecture

- **Three steps:** `start` adds a row and says where the bytes go, then they are sent, and `finish` checks them. Only finished files can be seen. With S3 the browser sends them straight to the bucket (`s3.ts`), otherwise to the app.
- **A row changes only from pending to ready to removed.** Rows of removed files stay for a day after the upload began, because its address may still work. `cleanUp` then removes the bytes again, and the row.
- **The row is added before the limits are counted**, so uploads at the same moment cannot pass them together.
- **`files.ts` is one file for two modules**, `chat/files`. With a bucket, chat reaches it through `sharedFiles` in its `links.ts`.
- After changing `plan-config.ts`, run `pnpm --filter @sedim/uploads build:plan`. `S3_BUCKET_URL`, `S3_KEY` and `S3_SECRET` turn on the test with a real bucket.

Routes, limits and known gaps: `apps/web/content/reference/uploads/api.md`.

---

## Payments Module Architecture

- **Test mode only.** `stripe.ts` refuses live keys, `webhook.ts` refuses live events. Do not change that without the owner of this repository.
- **Stripe is the truth.** The table `payment_customers` is a copy, one row per person. Only `sync.ts` writes what somebody has, and only what Stripe answered. An event says only whom to ask about.
- **`version` in the row:** a change that is based on an older version is refused and asked again. So an old answer never overwrites a newer one.
- **`access.ts` is pure:** a row goes in, a plan comes out. What is not clearly paid is `free`.
- **The checkout is stored before anybody gets its address**, so nobody has two pages to pay at.
- **Express:** `/payments/webhook` is mounted before `express.json()`, because Stripe signs the exact bytes. That is what `exact` on an injection is for.
- **Auth** calls `checkDelete` from its `links.ts` before the rule `beforeDelete`, so nothing is removed while Stripe is away, and then `onDelete`, which ends the subscription. If one fails, the account stays.
- `templates/fake-stripe.ts` is the Stripe of all tests, also of `sedim check`.
- After changing `plan-config.ts`, run `pnpm --filter @sedim/payments build:plan`.

Routes, limits and known gaps: `apps/web/content/reference/payments/api.md`.

---

## Connections Between Modules

Each module works alone, and never imports from another one except in its `links.ts`. The plan config marks that file with `links`, the installed modules it uses, and looks on the disk for them. `sedim add` writes the links files of all other modules again (`commands/links.ts`), so the order does not matter. Files of auth must also compile uncut with CLI 1.0.3, so auth has two versions of the file instead of blocks.

---

## CLI Engine

**Entry point:** `packages/cli/src/index.ts`

**Command flow for `sedim add <module>`:**
1. `commands/add.ts` → checks `sedim.config.ts` exists
2. `detector/index.ts` → detects stack (framework, ORM, language, DB)
3. `load-module-manifest.ts` → loads the manifest from `registry/`
4. `thinker/index.ts` → builds `InstallPlan` from manifest + detected context
5. `writer/apply-plan.ts` → executes file operations

**Upgrades:** `.sedim/base` keeps what was stamped. `writer/merge-edits.ts` merges a newer version into edited files with `git merge-file`. `sedim check` runs the stamped `check.ts` of each module.

**Local registry:** `registry/<module>/latest.json` — `pnpm build` copies it and the module sources into the npm package. CLI 1.0.3 and older still download from `main`, so what is on `main` must keep working for them.

---

## Testing

### Running tests

```bash
# All packages
pnpm test

# Auth module only
cd packages/auth && pnpm test

# CLI only
cd packages/cli && pnpm test
```

### Correctness tests

`pnpm test:correctness` runs a real app while servers crash and connections break, then checks the rules of every module. Each new module adds its own rules, see `packages/cli/tests/correctness/README.md`.

### Playground fixtures

Test stamping against real projects:

```bash
# 1. Next.js + Drizzle + TypeScript
cd apps/playground/nextjs-drizzle-ts
sedim init --force
sedim add auth
# Verify: tsc --noEmit in src/sedim/auth/
# Start: npm run dev

# 2. Express + Prisma + TypeScript
cd ../express-prisma-ts
sedim init --force
sedim add auth

# 3. Hono + plain JS
cd ../hono-no-orm-js
sedim init --force
sedim add auth

# 4. Next.js with existing next-auth
cd ../nextjs-existing-auth
sedim init --force
# Should detect conflict and warn
```

> **Note:** Run `sedim add auth --dry-run` first to preview without writing.

---

## Package Manager

This is a **pnpm monorepo**. All commands use `pnpm`.

```bash
pnpm install          # install all deps
pnpm build            # build all packages (via turbo)
pnpm test             # run all tests
pnpm --filter @sedim/cli dev   # run CLI in dev mode
```

---

## Key Conventions

- **No `any`** — use `unknown` and narrow properly
- **`--dry-run` first** — always preview before writing
- **Stamped files are user-owned** — don't add runtime library calls into stamped files
- **Vitest for all tests** — tests live in `src/__tests__/` per package
- **TypeScript strict** — `tsc --noEmit` must pass on all non-template source

---

## Known Loose Ends (v1)

These are known and acceptable for v1:

1. **`email.ts` consolidation** — `core/email.ts` is consolidated into `core/email-transport.ts`. `email-transport.ts` is the single stamped email implementation supporting multiple transports (nodemailer, resend, postmark, ses). `core/email.ts` re-exports from `email-transport.ts` for backwards compatibility with legacy projects.

2. **Rate limit windows are fixed with Redis**, so a guesser can use two windows' worth of attempts around a boundary. The account lock after 10 failures still applies.

3. **`sedim.config.ts` preferences and overrides** — `preferences` (`ui`, `confirmBeforeWrite`, `dryRunByDefault`) and `overrides` (`framework`, `orm`, `db`, `language`, `moduleSystem`, `structure`, `codeArchitecture`) are validated by `validate-sedim-config.ts` and applied by the thinker and detector via `applyConfigOverrides`.

---

*Last updated: 2026-05-24*