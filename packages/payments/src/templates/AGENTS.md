# Payments: guide for people and AI agents

People subscribe to a plan with Stripe. The routes are mounted at `{{API_BASE_PATH}}`. **What people can buy goes into `plans.ts`, the only file here you need to change.** This page states everything the module does, so there is no need to open the other files.

Work in this order: put your prices into `plans.ts`, ask `payments.planOf` where a plan is needed, then run the check (`npx tsx --test {{SRC_DIR}}/sedim/payments/check.ts`). It brings a small Stripe of its own.

**Test mode only.** A live key stops the app when it starts, and live events are refused. No real money can move.

## Finish the install

// #if drizzle
1. `drizzle.config.ts` knows the table. Create it with `npx drizzle-kit push`, or migrate.
// #endif
// #if mongodb
1. The collection `payment_customers` and its indexes are made when they are needed.
// #endif
// #if prisma
1. `sedim add` put the model into your Prisma schema. Create the table with `npx prisma migrate dev`.
// #if mysql
   MySQL takes "Ann" and "ann" for the same id. If yours can differ only in that, run this once: `ALTER TABLE payment_customers MODIFY userId VARCHAR(191) COLLATE utf8mb4_bin NOT NULL`.
// #endif
// #endif
// #if own-users
2. Fill in `getUser` in `{{SRC_DIR}}/sedim/payment-users.ts`. The module trusts it, so read a checked session there. When an account is deleted, call `await payments.checkEnd(userId)` before you remove anything, then `await payments.endFor(userId)`, and delete the account only if both did not throw. Call it once more after the deletion, for a checkout that another tab opened meanwhile. Otherwise the person goes on paying.
// #endif
3. In Stripe, in a sandbox: make a product for each plan with a price per month or year, and put the ids (`price_...`) into `plans.ts`.
4. `STRIPE_SECRET_KEY` is the secret test key (`sk_test_...`). A restricted key (`rk_test_...`) is safer, and the key of a sandbox you have not claimed yet (`rkcs_test_...`) works too. It needs to write customers, checkout sessions, subscriptions and the customer portal, and to read prices.
5. In Stripe, under Settings, Billing, Customer portal: save the settings once. Allow to update cards, to cancel at the end of the period, and to switch between your prices.
6. The webhook. On your computer run this, and put the secret it shows into `STRIPE_WEBHOOK_SECRET`:
   `stripe listen --forward-to localhost:3000{{API_BASE_PATH}}/webhook --events customer.subscription.created,customer.subscription.updated,customer.subscription.deleted,customer.deleted,checkout.session.completed,checkout.session.expired,invoice.paid,invoice.payment_failed`
   For a site, add `https://yourdomain.com{{API_BASE_PATH}}/webhook` in Stripe with the same events.
// #if express
7. `app.use('/payments/webhook', paymentsRouter)` has to come before `express.json()`, because Stripe signs the exact bytes. `sedim add` puts it there.
// #endif
// #if nextjs
7. People come back from Stripe to `/billing`. Set `BILLING_PAGE_URL` if your page is somewhere else.
// #endif
// #if express | hono | fastify
8. `APP_URL` is the address of this server. People come back from Stripe to `/billing` there. Set `BILLING_PAGE_URL` to the address of your page, such as `https://yourdomain.com/billing`.
// #endif

## Plans

```ts
// plans.ts
export const plans = {
  pro: { label: 'Pro', includes: ['100 projects'], prices: { month: 'price_1...', year: 'price_2...' } },
  team: { label: 'Team', prices: { month: 'price_3...' } },
} satisfies Plans
export const graceDays = 7 // how long people keep their plan after a payment failed
```

- `free` is what everybody has who did not pay. It is no entry here.
- What a plan costs is read from Stripe, so the page always shows what people pay.
- For a new price, people who pay the old one keep their plan only while the old id is in `plans.ts`. Keep it in an entry of its own, or move them to the new price in Stripe first.

## Ask for the plan

Always on the server, right before you do what costs money. What the browser says about a plan counts for nothing.

```ts
import { payments } from './sedim/payments'

if ((await payments.planOf(userId)) === 'free') return refuse(402, 'upgrade-needed')
```

It reads one row of your own database. Limits per plan:

```ts
const LIMITS = { free: 3, pro: 100 }
const most = LIMITS[(await payments.planOf(userId)) as keyof typeof LIMITS] ?? LIMITS.free
```

With the module uploads, in its `kinds.ts`: `limitsOf = async userId => ((await payments.planOf(userId)) === 'pro' ? { files: 10_000, bytes: 50 * 1024 ** 3 } : { files: 100, bytes: 1024 ** 3 })`.

// #if nextjs
## The page

`/billing` shows the plans to everybody, and to people with a login their own plan. The component is `<Billing />` in `ui/Billing.tsx`. For a screen of your own, use `paymentsApi` in `ui/payments-client.ts`.

// #endif
## Who has paid

1. Stripe is the truth, and the table `payment_customers` a copy of it. Only `sync.ts` changes the copy, and only with what Stripe answered.
2. An event says only whom to ask about. So one that comes twice, late or in the wrong order does no harm.
3. Paid is `active` or `trialing` with a price from `plans.ts`. After a failed payment (`past_due`) the plan stays for `graceDays`. Everything else is `free`.
4. If events get lost, Stripe is asked again when a period is over, when somebody left the checkout, and after a failed payment. While Stripe is away, the plan stays 3 days past its end.
5. Nobody can have two subscriptions: there is one open checkout per person, and none with a subscription.
6. A refund alone does not end a subscription. Cancel it in Stripe too.

The files that decide this are `plans.ts`, `access.ts`, `sync.ts` and `webhook.ts`. Change the last three only with a test.

## Your own code

```ts
await payments.planOf(userId) // 'free' or a name from plans.ts
await payments.statusOf(userId) // { plan, hasFailed, endsAt, renewsAt, isSubscribed }
await payments.sync(userId) // asks Stripe now
await payments.checkEnd(userId) // throws if endFor would not work now, such as while Stripe is away
await payments.endFor(userId) // ends the subscription at once, without a refund, and forgets the person
await payments.checkOld() // asks about everybody not checked for a day, 500 at most. Run it every hour
```

## Together with other modules

- **auth**: deleting an account asks Stripe first, before your `beforeDelete` rule runs, and then ends the subscription. If Stripe cannot be reached, the account and its data stay, and the person can try again.
- **jobs**: runs `checkOld` every hour. Without jobs, call it from a timer of your own.
- **notifications**: tells people when a payment failed, once for each time. If your server stops while it sends, the message comes later, and in rare cases the email comes twice.

When you change to another sandbox, empty the table `payment_customers`, because its customers do not exist there.

The order of installing does not matter.

## API

JSON in and out. Errors are `{ "error": code }`: 400 bad input, 401 signed out, 409 has a subscription already, 429 too many. No CSRF token is needed.

| Request | Body | Answer |
|---|---|---|
| `GET {{API_BASE_PATH}}` | | `{ status, plans }`. `status` is null without a login. Amounts are in cents |
| `POST {{API_BASE_PATH}}/checkout` | `plan, interval` (`month` or `year`) | `{ url }` of the page of Stripe, or 409 `already-subscribed` |
| `POST {{API_BASE_PATH}}/portal` | `{}` | `{ url }` to change the card or the plan, to cancel, and for invoices. 409 `no-subscription` for people who never paid |
| `GET {{API_BASE_PATH}}/return` | | asks Stripe, then goes to the page with the plans |
| `POST {{API_BASE_PATH}}/webhook` | an event of Stripe | 400 if the signature is wrong |

## Not in it

One-time purchases, teams and seats, usage limits, trials (one that you start in Stripe counts), coupons, tax, live keys.
