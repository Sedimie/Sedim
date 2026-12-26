# Sedim
![Sedim Banner](/assets/banner.jpeg)

[![Discord](https://img.shields.io/discord/1507846093105397993?color=7289DA&logo=discord&logoColor=white&label=discord)](https://discord.com/invite/H7yutstM)
[![GitHub Stars](https://img.shields.io/github/stars/Sedimie/Sedim?style=flat&logo=github)](https://github.com/Sedimie/Sedim)
[![npm downloads](https://img.shields.io/npm/dw/@sedim/cli?label=weekly%20downloads)](https://www.npmjs.com/package/@sedim/cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

**Install complete features. Own every line.**

Sedim is an open-source codegen CLI that stamps full-stack modules into your project, with out of the box working defaults. No runtime dependencies, no black boxes - every stamped file is readable, editable, and owned by you. Skip the 80% work done repetitively for just the 20% customizations on top.

```bash
npm install -g @sedim/cli

sedim init         # detects your stack
sedim add auth     # stamps auth into your project
```

The first POC for the stamping model is the Auth Module. Currently supports Next.js (full stack), Express and Hono (with React companion frontends; Vue projects get the backend only for now).

---

## See It In Action

[![Sedim Full Walkthrough](https://img.youtube.com/vi/HPEjs7-O_vk/maxresdefault.jpg)](https://youtu.be/HPEjs7-O_vk)

> 10-minute walkthrough - init, auth install, OAuth, TOTP, UI themes, and customization.

---

## Quick Start

**Requirements:** Node ≥ 18, an existing project with a supported framework and ORM.

### 1. Install the CLI

```bash
npm install -g @sedim/cli
```

### 2. Initialise your project

```bash
cd my-project
sedim init
```

Sedim detects your framework, ORM, and language and writes a `sedim.config.ts`. If anything is detected incorrectly, edit the config file directly.

### 3. Add auth

```bash
sedim add auth
```

> Before writing the module directly, you can also run `plan`, `diff`, or `--dry-run` commands for the module!

The CLI walks you through:

- **Environment detection**: confirms your framework, ORM, and language
- **Feature selection**: email/password, OAuth providers, TOTP, passkeys, magic links, teams, JWT, RBAC/ABAC
- **Frontend style**: headless, Tailwind styled, or themed with CSS tokens
- **Confirm the plan**: review exactly what files will be stamped before anything is written
- **Stamp**: files land in `src/sedim/auth/`
- **Environment variables**: add them on the spot or copy the printed list to your `.env`

### 4. Migrate and run

```bash
# Drizzle
npx drizzle-kit push

# or Prisma
npx prisma migrate dev --name add_auth

npm run dev
```

Sedim adds its tables to your Drizzle config or Prisma schema, and you run the migration. Only the tables of the modules and features you install are added. If you already have a `users` table, Sedim uses it and adds the columns it needs. If another table of yours has a name Sedim needs, it stops before it writes anything.

On SQLite, read what `drizzle-kit push` shows before you agree, and never use `--force` on real data: it can empty a table to change it.

Chat can also run on a login you already have: `sedim add chat --with own-users`, then connect it in `src/sedim/chat-users.ts`.

### 5. Check it, and keep it up to date

```bash
sedim check      # starts your app and tests every installed feature through it
sedim upgrade    # merges a newer Sedim into the files, your edits included
```

Commit the `.sedim` folder: `sedim upgrade` needs it to tell your changes from its own. `npx @sedim/cli@<version> upgrade` picks the version. If an upgrade brings new tables or columns, it says so and names the command.

---

## Use it with an AI agent

Sedim installs the finished feature, so your agent only writes what is special about your product. Paste this into Claude Code, Cursor, Codex or any other agent:

```
Run `npx @sedim/cli add auth chat --with email-password,totp,headless` and work from the guides it prints.
Leave Sedim's own files closed unless a test fails.
```

- Without a terminal the CLI asks nothing: it detects your stack, installs, wires the routes and prints a short guide.
- The guide stays in your project as `src/sedim/<module>/AGENTS.md`: every route, limit and rule on one page, for people too.
- Your product's rules go into `src/sedim/<module>/rules.ts`: who may sign up, who may talk to whom, what a message may contain.
- `src/sedim/testing.ts` starts your real app and signs people up, so tests of your own rules are a few lines.

The second sentence of the prompt matters. In our trials agents without it read the whole module first and cost about half as much again.

---

## What Gets Stamped

Running `sedim add auth` generates this structure in your project. You own every file.

The exact files that get stamped depend on the features you select during `sedim add auth` - OAuth providers, TOTP, magic links, JWT, and UI tier all gate which files are written. The structure below shows the full set of possible files; your install will include only the ones your selections require.

```
src/sedim/auth/
├── core/
│   ├── hash-password.ts      - Argon2id password hashing
│   ├── generate-token.ts     - session tokens, OTP codes, backup codes, PKCE verifiers
│   ├── session.ts            - session building and sliding-window validation
│   ├── pkce.ts               - RFC 7636 PKCE (S256 only)
│   ├── totp.ts               - RFC 6238 TOTP (Google Authenticator compatible)
│   ├── totp-crypto.ts        - AES-256-GCM encryption for TOTP secrets
│   ├── rate-limit.ts         - attempt limits for login, email and 2FA
│   ├── rbac.ts                - role-based access control
│   ├── abac.ts                - attribute-based access control
│   ├── jwt.ts                 - 15-minute tokens for your other services
│   ├── oidc.ts                - OIDC discovery and id_token validation
│   └── email-transport.ts     - multi-transport email (nodemailer/resend/postmark/ses)
├── adapters/
│   ├── framework/
│   │   ├── nextjs.ts          - Next.js App Router handler factory
│   │   ├── express.ts         - Express router
│   │   ├── hono.ts            - Hono route registration
│   │   ├── operations.ts      - all auth operations (login, signup, OAuth, TOTP, etc.)
│   │   └── framework-config.ts - OAuth provider configuration
│   ├── drizzle.ts             - Drizzle ORM adapter
│   ├── prisma.ts              - Prisma ORM adapter
│   └── types.ts               - DatabaseAdapter interface and types
├── ui/
│   ├── auth-client.ts          - client-side auth fetch utilities
│   ├── use-auth.ts             - React hook for auth state
│   ├── headless/              - unstyled, logic-only components
│   │   ├── LoginForm.tsx
│   │   ├── SignupForm.tsx
│   │   ├── ForgotPasswordForm.tsx
│   │   ├── ResetPasswordForm.tsx
│   │   ├── MagicLinkForm.tsx
│   │   ├── OAuthButton.tsx
│   │   └── TotpVerifyForm.tsx
│   ├── tailwind/               - Tailwind-styled components
│   └── themed/                 - pre-built themes with CSS tokens
│       ├── modern-tokens.css   - glassmorphism theme
│       ├── minimal-tokens.css  - neumorphism theme
│       └── colorful-tokens.css - neubrutalism theme
├── schema.ts                   - Drizzle schema (users, sessions, oauth_accounts, etc.)
└── index.ts                    - module barrel export
```

The stamped auth route handler lands at `src/app/api/auth/[...all]/route.ts` (Next.js) or equivalent for other frameworks.

---

## Auth Module

Auth is the first Sedim module. It ships with everything, none of it is a black box.

### Features

| Feature | Detail |
|---|---|
| **Password auth** | Argon2id (OWASP params), account lockout after 10 failed attempts |
| **Session management** | SHA-256 hashed tokens, httpOnly cookies, full revocation |
| **OAuth** | Google, GitHub, Discord: PKCE (RFC 7636) on all flows |
| **TOTP** | RFC 6238, AES-256-GCM encrypted secrets at rest, backup codes |
| **Passkeys** | Sign in with a fingerprint, face or security key |
| **Teams** | Owner, admin and member roles, invitations by email |
| **Account changes** | New password, new email address, delete the account |
| **Magic links** | No email enumeration, supports SMTP / Resend / Postmark / SES |
| **JWT** | 15-minute signed tokens for your other services, handed out by the session |
| **RBAC / ABAC** | Role and attribute-based checks for your own routes |
| **Rate limiting** | In-memory or Redis store |

### Stack Support

| Framework | Drizzle | Prisma |
|-----------|:-------:|:------:|
| Next.js (App Router) | ✓ | ✓ |
| Express | ✓ | ✓ |
| Hono | ✓ | ✓ |

| Email provider | Supported |
|---|:---:|
| Nodemailer (SMTP) | ✓ |
| Resend | ✓ |
| Postmark | ✓ |
| AWS SES | ✓ |

| Database | Drizzle | Prisma |
|---|:---:|:---:|
| PostgreSQL | ✓ | ✓ |
| SQLite | ✓ | ✓ |
| MySQL | ✓ | ✓ |
| Neon | ✓ | as PostgreSQL |
| Turso | ✓ | not yet |
| Cloudflare D1 | auth only, with Hono on Workers ([#112](https://github.com/Sedimie/Sedim/issues/112)) | not yet |
| MongoDB | with the `mongodb` driver, also next to Mongoose | no |

Turso takes its token in the address: `DATABASE_URL=libsql://<name>.turso.io?authToken=<token>`. On serverless, keep login limits in Redis (`rateLimiter.store` in `config.ts`), because every copy of a function counts for itself. On D1 they are in the database.

Known limits of each database: [auth reference](apps/web/content/reference/auth/api.md#databases).

### UI Tiers

Three levels so you use your own design system or ship immediately.

**Headless** - zero CSS, pure logic and markup. Bring your own styles.

**Tailwind** - fully styled with Tailwind classes, works with your existing Tailwind config.

**Themed** - pre-built themes with CSS tokens. Ships `modern` (glassmorphic), `minimal` (neumorphic), and `colorful` (neubrutalist).

### Environment Variables

```bash
# Required
AUTH_SECRET=                    # min 32 chars, used for session signing
DATABASE_URL=                   # your database connection string

# OAuth - add only the providers you selected
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
DISCORD_CLIENT_ID=
DISCORD_CLIENT_SECRET=

# Email - add only the provider you selected
SMTP_HOST=
SMTP_PORT=
SMTP_USER=
SMTP_PASS=
RESEND_API_KEY=
POSTMARK_API_KEY=
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=

# Optional
REDIS_URL=                      # if using Redis for rate limiting or sessions
```

---

## Architecture

Sedim uses a **stamp model**, not a runtime SDK:

```
sedim add auth  →  generates files into src/sedim/auth/
                   (standalone forever, no sedim dependency at runtime)
```

The CLI has four components:

| Component | What it does |
|---|---|
| **Detector** | Reads your project, framework, ORM, language, existing config |
| **Planner (Thinker)** | Combines the module manifest with your feature selections into a stamp plan |
| **Writer** | Executes the plan: files, tables in your schema, env var list |
| **Showbaby** | Shows you exactly what was stamped and what to do next |

Every module is described by a **manifest** (`registry/<module>/latest.json`) - a declarative spec of every file the module can stamp, what features gate each file, and what environment variables are required. The CLI reads the manifest, applies your choices, and stamps only what you need.

### Flow

```
Developer runs "sedim add auth"
        ↓
    Detector → identifies framework, ORM, language
        ↓
    Thinker  → loads registry manifest + module plan-config
               + feature selections → InstallPlan
        ↓
    Writer   → stamps files to src/sedim/auth/
               → adds the tables to your Drizzle config or Prisma schema
               → lists env vars
        ↓
    Showbaby → confirms what was written + next steps
```

The module source lives in `packages/<module>/src/` - this is where auth logic, UI components, adapters, and templates live. The CLI reads from here when stamping. `packages/core/` holds shared TypeScript types used by both the CLI and all modules.

---

## Registry

Module manifests live in the [`registry/`](https://github.com/Sedimie/Sedim/tree/main/registry) directory. Each CLI release carries its own copy of the modules, so one version always installs the same code, also without a network. To get newer code, use a newer CLI: `npx @sedim/cli@latest add auth` updates the files you never changed and keeps the ones you did.

**Available modules:**

| Module | Status |
|---|---|
| `auth` | Available |
| `jobs` | Available: background jobs, retries and schedules ([reference](./apps/web/content/reference/jobs/api.md)) |
| `notifications` | Available: in-app inbox, email, push and preferences ([reference](./apps/web/content/reference/notifications/api.md)) |
| `uploads` | Available: private files, limits, in a folder or an S3 bucket ([reference](./apps/web/content/reference/uploads/api.md)) |
| `payments` | Not released yet: subscriptions with Stripe, test mode only ([reference](./apps/web/content/reference/payments/api.md)) |
| `chat` | Available, needs `auth` ([reference](./apps/web/content/reference/chat/api.md)) |
| `WebRTC` | On the roadmap |
| `WalletAdapters` | On the roadmap |
| `ai-rag` | On the roadmap |

---

## Philosophy

Most tools give you an API to call. Customization is what's keeping modularizing full stack features at bay, but with the codegen model, you own the code, and hence customize it however much you want. This is not just a library to cut your grunt work - you can learn the overall implementations it uses to be able to basically use the full stack features as boilerplate code.

When you run `sedim add auth`, you get the auth system, not a dependency on one. The files live in your repo, show up in your git history, and bend to whatever you need them to do. Sedim writes the first version. Everything after that is yours.

*The best code is code you own.*

AI Agentic coding is another thing that this might clash with, but an AI tool might hallucinate and give 90% accuracy, leave out security considerations and make it tough to customize while also using up 3 hours and a considerable amount of tokens. This allows you to skip directly to the customizations part, with 100% hit-rate since it's static codegen, and 0 cost for the grunt work with upto date security standards being followed. Use AI tools on top of this to speed you up and make your workflow unbelievably fast.

---

### Check out the docs

Full documentation - customization guides, adapter references, module authoring, and escape hatches - is at [sedim-web.vercel.app](https://sedim-web.vercel.app).

### Contributing

Open Source Week is live and the backlog is tiered for every level. The path in:

1. Read the [direction RFC](https://github.com/orgs/Sedimie/discussions/25) to see where Sedim is headed, and push back on it.
2. Pick a [good first issue](https://github.com/Sedimie/Sedim/labels/good%20first%20issue) - the concept guides and theme issues are self-contained and make a great first PR.
3. Read [CONTRIBUTING.md](./CONTRIBUTING.md) for setup, architecture, and the module/adapter interface.
4. Learn the concepts in the [docs](https://sedim-web.vercel.app), and say hi on [Discord](https://discord.com/invite/H7yutstM).

To add a framework adapter, ORM adapter, or a new module, CONTRIBUTING.md documents the full pattern - adding an adapter for a supported module takes a few hours once you understand it.

### Watch the Full Walkthrough

[![Sedim Full Walkthrough](https://img.youtube.com/vi/HPEjs7-O_vk/maxresdefault.jpg)](https://youtu.be/HPEjs7-O_vk)

> 10-minute walkthrough - init, auth install, OAuth, TOTP, UI themes, and customization.
> [Watch on YouTube](https://youtu.be/HPEjs7-O_vk)