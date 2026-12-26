---
title: Payments API
description: Subscriptions with Stripe, and who has paid, in the payments module.
slug: payments/api
---

People subscribe to a plan on the pages of Stripe, and your app asks one question: which plan does this person have?

```bash
sedim add payments
```

**Test mode only.** The module refuses live keys, so no real money can move. That stays until it was reviewed from outside.

It works with Next.js, Express, Hono and Fastify, in TypeScript, with Drizzle or Prisma, on Postgres, MySQL or SQLite, and with MongoDB. It uses Sedim auth, or the login you have: `--with own-users`. The code lands in `src/sedim/payments` and is yours. The guide next to it, `AGENTS.md`, has the setup in Stripe and the recipes for your stack.

```ts
// src/sedim/payments/plans.ts
export const plans = {
  pro: { label: 'Pro', includes: ['100 projects'], prices: { month: 'price_1...', year: 'price_2...' } },
} satisfies Plans
export const graceDays = 7

// on your server, before you do what costs money
if ((await payments.planOf(userId)) === 'free') return refuse(402)
```

## Functions

| Call | Result |
| --- | --- |
| `payments.planOf(userId)` | `free`, or a name from `plans.ts` |
| `payments.statusOf(userId)` | `plan`, `hasFailed`, `endsAt`, `renewsAt`, `isSubscribed` |
| `payments.sync(userId)` | Asks Stripe now |
| `payments.checkEnd(userId)` | Throws if `endFor` would not work now. Call it before you remove data of the person |
| `payments.endFor(userId)` | Ends the subscription at once, without a refund. For accounts that are deleted |
| `payments.checkOld()` | Asks about everybody who was not checked for a day. Run it every hour |

## Routes

Mounted at `/payments`, or `/api/payments` in Next.js.

| Request | Body | What it does |
| --- | --- | --- |
| `GET /` | | The plans with their prices from Stripe, and the plan of the signed-in user |
| `POST /checkout` | `plan, interval` | The address of Stripe's page to pay |
| `POST /portal` | `{}` | The address of Stripe's page to change the card or the plan, cancel, and see invoices |
| `GET /return` | | Where people come back to. Asks Stripe, then shows your page |
| `POST /webhook` | an event | From Stripe, checked by its signature |

## Screens

`<Billing />` shows the plans to everybody, and your own plan if you are signed in, for React. In Next.js it is at `/billing`. Styled, in light and dark, or without styles.

## Guarantees

- **Only Stripe says who has paid.** Not the browser, not the page people come back to, and not the content of an event.
- **Events can come twice, late, in any order or never.** The app ends up with what Stripe knows.
- **Nobody gets two subscriptions**, also with two tabs or a double click.
- **What is not clearly paid is free.** After a failed payment people keep their plan for 7 days, which you can change. While Stripe is away, plans stay 3 days past their end.
- **A deleted account does not go on paying.** If Stripe cannot be reached, the account stays until it can.

## Together with other modules

It does not matter which module you add first.

- **Auth:** deleting an account ends its subscription.
- **Jobs:** runs `checkOld` every hour. Without jobs, call it from a timer of your own.
- **Notifications:** tells people when a payment failed.

## Limits

- Test mode only, and only subscriptions. No one-time purchases, teams and seats, usage limits, coupons or tax. A trial that you start in Stripe counts as paid.
- Not on Cloudflare Workers, and not for JavaScript projects.
- A refund alone does not end a subscription. Cancel it in Stripe too.
- A subscription that is ended by hand in Stripe, and whose event is lost, is noticed within a day or two if `checkOld` runs.
- An auth from an older Sedim has to be upgraded first: `sedim upgrade auth`.
- With Prisma on MySQL, two user ids that differ only in capital letters cannot both pay, until you run the line in `AGENTS.md`.
- Tested in a real Stripe sandbox: buying, changing and cancelling a plan, a failed card, deleting an account. A renewal after a whole month was not, because Stripe only lets claimed sandboxes jump in time.
