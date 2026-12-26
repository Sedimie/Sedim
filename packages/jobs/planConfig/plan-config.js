// src/plan-config.ts
import { existsSync, readFileSync } from "fs";
import path from "path";
var ANCHOR = { express: "app.listen", fastify: "app.listen", hono: "export default" };
function createJobsPlanConfig(ctx, features) {
  const src = ctx.structure.srcDir ?? "src";
  const dir = `${src}/sedim/jobs`;
  const framework = ctx.framework.value;
  const isMongo = ctx.db.value === "mongodb" && ctx.orm.value === "none";
  const orm = isMongo ? "mongodb" : ctx.orm.value;
  const anchor = ANCHOR[framework];
  const serverless = features.includes("serverless");
  const instrumentation = `${src}/instrumentation.ts`;
  const own = framework === "nextjs" && existsSync(path.join(ctx.projectRoot, instrumentation)) ? readFileSync(path.join(ctx.projectRoot, instrumentation), "utf8") : "";
  const hasOwn = !serverless && own !== "" && !own.includes("(await import('./sedim/jobs')).jobs.start()");
  const register = own.match(/function register\s*\([^)]*\)[^{]*\{/)?.[0];
  const problems = [
    !ctx.supports?.includes("feature-blocks") && "Background jobs need a newer Sedim: npm install -g @sedim/cli@latest",
    ctx.db.evidence.join().startsWith("D1 database") && "Background jobs do not run on Cloudflare Workers. Use Cloudflare Queues and Cron Triggers there.",
    ctx.language.value === "javascript" && "JavaScript projects are not supported yet. Background jobs need TypeScript.",
    framework !== "nextjs" && !anchor && "Background jobs work with Next.js, Express, Hono and Fastify.",
    serverless && framework !== "nextjs" && "The serverless setup is for Next.js. Elsewhere choose always-on, or call `jobs.runDue()` in a route of your own.",
    serverless && own.includes("./sedim/jobs") && `${instrumentation} still starts the jobs in every function. Remove that line first, or the file if nothing else is in it.`,
    hasOwn && !register && `Sedim starts the jobs in ${instrumentation}. Add this there first: export function register() {}`,
    orm !== "drizzle" && orm !== "prisma" && !isMongo && "Background jobs need Drizzle or Prisma, or MongoDB.",
    orm === "drizzle" && ctx.db.value === "mongodb" && "Found both Drizzle and MongoDB. Say which database Drizzle uses in sedim.config.ts: overrides: { db: 'postgres' }",
    orm === "prisma" && ctx.db.value === "mongodb" && "With MongoDB, Sedim uses the mongodb driver, not Prisma.",
    orm === "drizzle" && ctx.db.evidence.join().includes("@planetscale/database") && "The driver @planetscale/database is not supported. PlanetScale also works with mysql2, so install that instead."
  ].filter((problem) => typeof problem === "string");
  const file = (templateKey, outputPath, overwriteStrategy = "skip") => ({
    templateKey: templateKey.startsWith("auth/") ? templateKey : `jobs/${templateKey}`,
    outputPath: () => outputPath,
    overwriteStrategy
  });
  const links = [["auth", "auth/links.ts"], ["notifications", "notifications/email.ts"], ["notifications", "notifications/push.ts"], ["uploads", "uploads/config.ts"], ["payments", "payments/config.ts"]];
  const templates = [
    ...["types", "cron", "engine"].map((name) => file(name, `${dir}/${name}.ts`)),
    file(`db-${orm}`, `${dir}/db.ts`),
    ...isMongo ? [] : [orm === "prisma" ? file("schema.prisma", `${dir}/schema.prisma`) : file({ sqlite: "schema", mysql: "schema-mysql" }[ctx.db.value] ?? "schema-pg", `${dir}/schema.ts`)],
    file(`templates/adapter/${orm}`, `${src}/sedim/jobs-adapter.ts`, "ask"),
    file("templates/index", `${dir}/index.ts`),
    file("templates/jobs", `${dir}/jobs.ts`, "ask"),
    { ...file("templates/links", `${dir}/links.ts`), links: [...new Set(links.filter(([, sign]) => existsSync(path.join(ctx.projectRoot, src, "sedim", sign))).map(([name]) => name))] },
    file("templates/check", `${dir}/check.ts`),
    file("templates/AGENTS.md", `${dir}/AGENTS.md`)
  ];
  const dbFile = `${src}/db/index.ts`;
  if (isMongo) templates.push(file("auth/templates/db/mongo", `${src}/sedim/mongo.ts`));
  else if (orm === "prisma") templates.push(file("auth/templates/db/prisma-client", `${src}/lib/prisma.ts`));
  else if ((ctx.structure.dbFile ?? dbFile) === dbFile) templates.push(file("auth/db/client", dbFile));
  if (serverless) templates.push(file("templates/routes/nextjs", `${src}/app/api/jobs/run/route.ts`, "ask"));
  else if (framework === "nextjs" && !hasOwn) templates.push(file("templates/instrumentation", instrumentation));
  const entry = (c) => c.codeArchitecture.appEntrypoint?.file ?? null;
  const inject = (type, variant) => ({ type, target: entry, variants: { [framework]: variant } });
  const needsLibsql = orm === "drizzle" && ctx.db.evidence.join().includes("needs @libsql/client");
  return {
    moduleName: "jobs",
    version: "0.1.0",
    templates,
    injections: anchor ? [
      inject("import", { payload: `import { jobs } from './sedim/jobs'`, anchor: "import", position: "after" }),
      inject("route", { payload: "jobs.start()", anchor, position: "before" })
    ] : hasOwn && register ? [
      {
        type: "middleware",
        target: () => instrumentation,
        variants: { nextjs: { payload: "  if (process.env.NEXT_RUNTIME === 'nodejs') void import('./sedim/jobs').then(({ jobs }) => jobs.start())", anchor: register, position: "after" } }
      }
    ] : [],
    dependencies: [...isMongo ? ["mongodb"] : [], ...needsLibsql ? ["@libsql/client"] : []],
    devDependencies: [],
    envVars: [
      { key: "DATABASE_URL", description: "Database connection string.", example: "postgresql://user:password@localhost:5432/mydb", required: true },
      ...serverless ? [{ key: "CRON_SECRET", description: "Random secret of the timer that calls /api/jobs/run.", example: "openssl rand -hex 32", required: true }] : []
    ],
    schemaTables: ["background_jobs"],
    peerContracts: [],
    ...problems.length > 0 && { _unsupportedReasons: problems }
  };
}
export {
  createJobsPlanConfig
};
