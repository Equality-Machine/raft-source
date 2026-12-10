// Database migrations for the self-hosted deployment. Runs inside the server image
// (bin/deploy.sh mounts this directory at /selfhost):
//   node --import @oxc-node/core/register /selfhost/migrate.mjs
//
// It follows raftdev's local recipe (scripts/dev/raftdev.ts devMigrationSteps), not the
// hosted production one: the steps of the server's `db:migrate:deploy` package script,
// minus the three that only apply to Raft's own production (operator DSN preflight and
// grants for operator roles that do not exist here), plus every post-migration index
// create script before the index check. Every step is idempotent, so it runs on each deploy.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_DIR = "/app/packages/server";
const SKIPPED = new Set([
  "scripts/migration-preflight.ts",
  "scripts/verify-feature-flag-admin-privileges.ts",
  "scripts/verify-app-admin-privileges.ts",
]);
const VERIFY = "scripts/verify-post-migration-indexes.ts";
const STEP = /^node --import @oxc-node\/core\/register (scripts\/[\w.-]+\.ts)$/;

function scriptOf(command, what) {
  const match = STEP.exec(command.trim());
  if (!match) throw new Error(`unexpected ${what}: ${command.trim()} (selfhost/scripts/migrate.mjs needs updating)`);
  return match[1];
}

const scripts = JSON.parse(readFileSync(`${SERVER_DIR}/package.json`, "utf8")).scripts;
const deploy = (scripts["db:migrate:deploy"] ?? "").split("&&").map((s) => scriptOf(s, "db:migrate:deploy step"));
for (const skipped of SKIPPED) {
  if (!deploy.includes(skipped)) throw new Error(`db:migrate:deploy no longer runs ${skipped}; review selfhost/scripts/migrate.mjs`);
}
const steps = deploy.filter((s) => !SKIPPED.has(s));
const verifyAt = steps.indexOf(VERIFY);
if (verifyAt === -1) throw new Error(`db:migrate:deploy no longer runs ${VERIFY}`);

const { POST_MIGRATION_INDEXES } = await import(`${SERVER_DIR}/src/db/postMigrationIndexes.ts`);
const extra = [];
for (const name of new Set(POST_MIGRATION_INDEXES.map((spec) => spec.createScript))) {
  const command = scripts[name];
  if (command === undefined) throw new Error(`post-migration index script ${name} is not a package script`);
  const script = scriptOf(command, `${name} command`);
  if (!steps.includes(script) && !extra.includes(script)) extra.push(script);
}
const plan = [...steps.slice(0, verifyAt), ...extra, ...steps.slice(verifyAt)];

const started = Date.now();
for (const [i, script] of plan.entries()) {
  console.log(`[selfhost-migrate] ${i + 1}/${plan.length} ${script}`);
  const result = spawnSync("node", ["--import", "@oxc-node/core/register", script], {
    cwd: SERVER_DIR,
    stdio: "inherit",
    env: process.env,
  });
  if (result.status !== 0) {
    console.error(`[selfhost-migrate] FAILED at ${script} (exit ${result.status ?? result.signal})`);
    process.exit(1);
  }
}
console.log(`[selfhost-migrate] done: ${plan.length} steps in ${((Date.now() - started) / 1000).toFixed(1)}s`);

// This fork's own data changes (selfhost/README.md, "内部定制"), after upstream's migrations: every
// fork-steps/*.sql file, in name order, each in its own transaction. Never as drizzle migrations,
// whose numbers would one day collide with upstream's. Each file must be safe to run again: they all
// run on every deploy. Only with RAFT_INTERNAL on (compose.yaml), like the rest of the fork's behavior.
if (/^(?:on|1|true|yes)$/iu.test(process.env.RAFT_INTERNAL?.trim() ?? "")) {
  const here = dirname(fileURLToPath(import.meta.url));
  const forkDir = join(here, "fork-steps");
  const files = readdirSync(forkDir).filter((f) => f.endsWith(".sql")).sort();
  const pg = createRequire(`${SERVER_DIR}/package.json`)("pg");
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    for (const file of files) {
      console.log(`[selfhost-migrate] fork step ${file}`);
      await client.query("BEGIN");
      try {
        await client.query(readFileSync(join(forkDir, file), "utf8"));
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        console.error(`[selfhost-migrate] FAILED at fork step ${file}: ${err?.message ?? err}`);
        process.exit(1);
      }
    }
  } finally {
    await client.end();
  }
  console.log(`[selfhost-migrate] fork steps done: ${files.length}`);
} else {
  console.log("[selfhost-migrate] RAFT_INTERNAL is off: fork steps skipped");
}
