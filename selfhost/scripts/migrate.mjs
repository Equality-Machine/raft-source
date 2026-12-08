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
import { readFileSync } from "node:fs";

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
