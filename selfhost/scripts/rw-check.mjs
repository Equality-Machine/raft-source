// Exit 0 when RisingWave has every relation the server needs (the same list the upstream
// bootstrap asserts), 1 otherwise. Runs inside the server image with the repository's
// scripts/dev mounted at /app/scripts/dev (bin/deploy.sh):
//   node --import @oxc-node/core/register /selfhost/rw-check.mjs
import pg from "/app/packages/server/node_modules/pg/lib/index.js";

const { RISINGWAVE_REQUIRED_RELATIONS } = await import("/app/scripts/dev/raftdev-risingwave-bootstrap.ts");

const client = new pg.Client({
  connectionString: process.env.RISINGWAVE_DATABASE_URL,
  connectionTimeoutMillis: 10_000,
});
try {
  await client.connect();
  const { rows } = await client.query(
    "SELECT name FROM rw_catalog.rw_relations WHERE name = ANY($1::varchar[])",
    [RISINGWAVE_REQUIRED_RELATIONS],
  );
  const present = new Set(rows.map((row) => row.name));
  const missing = RISINGWAVE_REQUIRED_RELATIONS.filter((name) => !present.has(name));
  if (missing.length > 0) {
    console.log(`[rw-check] missing ${missing.length}/${RISINGWAVE_REQUIRED_RELATIONS.length}: ${missing.slice(0, 8).join(", ")}`);
    process.exit(1);
  }
  console.log(`[rw-check] ok: ${RISINGWAVE_REQUIRED_RELATIONS.length} relations`);
} catch (error) {
  console.log(`[rw-check] unreachable: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
} finally {
  await client.end().catch(() => {});
}
