# Correctness tests

They install the modules into a fresh Express app and use it like many people at once, at random. Meanwhile servers are killed, connections of visitors and of the database are cut, and requests arrive twice at the same moment. Then everything is started again, and the rules of every module have to hold: no message is lost, a team has one owner, a link works once.

```bash
pnpm --filter @sedim/cli build            # the tests install with the built CLI
cd packages/cli
npx tsx tests/correctness/run.mts                                     # SQLite, one server, 20 seconds
npx tsx tests/correctness/run.mts --db postgres --seconds 60          # Postgres and Redis, two servers
npx tsx tests/correctness/run.mts --modules chat --seed 7             # one module alone
```

| Option | |
|---|---|
| `--db` | `sqlite`, `postgres`, `mysql` or `mongodb`. Postgres and Redis are started for the test, from `PATH`, `PG_BIN` and `REDIS_BIN` |
| `--orm` | `drizzle` or `prisma`. MongoDB has none |
| `--modules` | names with commas, installed in this order |
| `--seconds` | how long things break. Long runs find rarer problems |
| `--seed` | the same random choices again. The moment of a crash is never exactly the same, so repeat a seed a few times |
| `--workers` | how many people act at the same moment, 12 |
| `--app` | a folder to keep the app in. The next run with it skips the install, so empty it after changing a template |

A broken rule prints what was expected and what was found. `history.log` and `server.log` in the app folder tell what happened before. Without `--app`, the folder is deleted when all rules hold.

A module that has no routes gets some for the test, see `jobs-app.mts` and `notifications-app.mts`.

## Adding a module

Write `<module>.mts` with a `Rules` object, and name it in `run.mts` and in `FEATURES` of `app.mts`.

- `setup` runs once, before anything breaks.
- `actions` run at random, many at the same moment. Remember what the server confirmed.
- `check` runs at the end. Compare that with what the app shows, and call `world.broken(rule, detail)`.

An answer with status 0 means that nobody knows if it happened. Never count it as refused: either repeat it with `world.insist`, as a browser does, or accept both results in `check`.

`S3_BUCKET_URL`, `S3_KEY` and `S3_SECRET` let uploads and the attachments of chat go into a bucket, such as one of MinIO. Without them, files go into a folder.

Payments use a small Stripe that runs inside the tests. It is away now and then, and its events come late, twice, in any order or never.

`DATABASE_SERVER` and `REDIS_SERVER` name servers that run already, for example `mysql://root:test@db:3306` and `redis://redis:6379`. Each run makes its own database there. MySQL and MongoDB always need this.

After the database drops its connections, Prisma 6 answers with P1017 for up to 15 seconds. That is Prisma, and the tests wait for it.

Not covered: frameworks other than Express, a power cut of the database itself.
