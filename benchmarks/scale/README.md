# Scale test

How many people can Sedim chat carry, and what fills up first?

Opens one event stream per person against several servers behind Redis, sends messages at a steady rate into groups, and checks that every member got every message.

## Result: 25 December 2026

One 16-core computer ran everything: the servers, Postgres, Redis and this test. Groups of 50, so one message is 50 deliveries.

| Servers | People online | Messages a second | Half delivered within | 99% within | Lost |
|---|---|---|---|---|---|
| 1 | 5,000 | 100 | 14 ms | 75 ms | 0 |
| 3 | 10,000 | 400 | 19 ms | 115 ms | 0 of 120,000 |
| 6 | 30,000 | 300 | 24 and 212 ms | 313 and 998 ms | 0 of 90,000 |
| 6 | 30,000 | 800 asked, 448 to 500 reached | 2.0 to 2.6 s | 3.6 to 5.0 s | 0 of 200,000 |

Rows with two numbers are separate runs, and show how much they vary. The first two rows were measured before the Redis change below.

**The servers fill up first.** Six of them were full at about 4,000 deliveries a second each, while three carried 6,700 each, because all share one computer. Plan with 4,000. Idle streams cost little. When the servers are full, messages arrive late but are not lost.

**Redis had been doing 50 times the work.** Each person in a group was sent their own Redis message. Now each event goes through Redis once. That cut Redis processor time by about 80%, and did not raise the ceiling, because Redis was not what filled up.

## Read this before quoting it

- 30,000 is the most we opened. Nothing here says what 100,000 people do.
- One computer has no network between its parts. Real servers will be slower per message, and will not share a processor with the test.
- People here only listen and send. Nobody signs in, reconnects or scrolls back during the test.

## Run it

Needs Linux, Postgres and Redis. Make an Express project with Drizzle, add `npx sedim add auth chat --with email-password,redis,headless`, and set `DATABASE_URL`, `REDIS_URL`, `AUTH_SECRET` and `APP_URL`.

```bash
node benchmarks/scale/run.mjs <project> <servers> <people> <messages a second> [group size] [seconds]
```

It fills the database it is given. Use an empty one.
