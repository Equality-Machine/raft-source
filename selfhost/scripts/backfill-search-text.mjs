// This fork: recompute messages.search_text after the internal Raft's switch to jieba's search mode
// (packages/server/src/services/searchTokenizer.ts: with RAFT_INTERNAL on, buildSearchText is the
// index side, cut_for_search, so 财务 finds 财务报告). New and edited messages get it on their own;
// this brings the messages stored before up to date. Runs inside the server image, like migrate.mjs
// (selfhost/README.md「中文搜索」):
//
//   compose run --rm --no-deps -T -v "$SELF/scripts:/selfhost:ro" server \
//     node --import @oxc-node/core/register /selfhost/backfill-search-text.mjs [--batch-size 500] [--pause-ms 0] [--dry-run]
//
// It walks messages in id order, a batch at a time, each batch its own statement. It changes a row
// only when its search_text is exactly what the old builder (jieba cut) makes of its content, and
// only if no one changed the row meanwhile. Rows other writers gave another text (raw text from an
// external source, "" for a retracted message), deleted messages and rows without search_text are
// left as they are. Running it again changes nothing more: already upgraded rows are counted and
// skipped. Each changed row also re-copies its vector to message_server_timeline (its trigger) and
// reaches RisingWave as a CDC update; --pause-ms spaces the batches out on a large table.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const SERVER_DIR = process.env.RAFT_SERVER_DIR ?? "/app/packages/server";
const RAFT_INTERNAL_ON = /^(?:on|1|true|yes)$/iu;
const FIRST_ID = "00000000-0000-0000-0000-000000000000";

export function parseArgs(argv) {
  const options = { batchSize: 500, pauseMs: 0, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--batch-size" && argv[i + 1]) options.batchSize = Math.min(5000, Math.max(1, Number.parseInt(argv[++i], 10) || 500));
    else if (arg === "--pause-ms" && argv[i + 1]) options.pauseMs = Math.max(0, Number.parseInt(argv[++i], 10) || 0);
    else throw new Error(`unknown argument: ${arg} (usage: [--batch-size 500] [--pause-ms 0] [--dry-run])`);
  }
  return options;
}

/**
 * What to do with one message: "update" (to `next`), "current" (already the new text) or "other"
 * (a text this builder did not make; left alone).
 */
export function planRow(row, tokenizer) {
  const content = row.content ?? "";
  const next = tokenizer.buildSearchIndexText(content);
  if (row.search_text === next) return { action: "current" };
  const previous = tokenizer.tokenizeSearchText(content).join(" ");
  if (row.search_text === previous) return { action: "update", next };
  return { action: "other" };
}

/**
 * The backfill over any client with `query(text, params)` (pg's Client, or PGlite in a test).
 * Returns the counts it also logs.
 */
export async function backfillSearchText({ client, tokenizer, batchSize = 500, pauseMs = 0, dryRun = false, log = console.log }) {
  const counts = { scanned: 0, updated: 0, current: 0, other: 0, raced: 0 };
  let after = FIRST_ID;
  for (;;) {
    const { rows } = await client.query(
      `SELECT id::text AS id, content, search_text
         FROM messages
        WHERE id > $1::uuid AND deleted_at IS NULL AND search_text IS NOT NULL AND search_text <> ''
        ORDER BY id
        LIMIT $2`,
      [after, batchSize],
    );
    if (rows.length === 0) break;
    after = rows[rows.length - 1].id;
    counts.scanned += rows.length;
    const ids = [];
    const previous = [];
    const next = [];
    for (const row of rows) {
      const plan = planRow(row, tokenizer);
      if (plan.action === "update") {
        ids.push(row.id);
        previous.push(row.search_text);
        next.push(plan.next);
      } else {
        counts[plan.action] += 1;
      }
    }
    if (ids.length > 0) {
      if (dryRun) {
        counts.updated += ids.length;
      } else {
        // Only where search_text is still what was read: an edit in between keeps its own text.
        const result = await client.query(
          `UPDATE messages AS m
              SET search_text = v.next
             FROM unnest($1::uuid[], $2::text[], $3::text[]) AS v(id, previous, next)
            WHERE m.id = v.id AND m.search_text = v.previous`,
          [ids, previous, next],
        );
        const changed = Number(result.rowCount ?? result.affectedRows ?? 0);
        counts.updated += changed;
        counts.raced += ids.length - changed;
      }
    }
    log(`[backfill-search-text] ${counts.scanned} scanned, ${counts.updated} ${dryRun ? "to update" : "updated"}, ${counts.current} already current, ${counts.other} left alone`);
    if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
  }
  return counts;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!RAFT_INTERNAL_ON.test(process.env.RAFT_INTERNAL?.trim() ?? "")) {
    console.log("[backfill-search-text] RAFT_INTERNAL is off: messages keep upstream's search text, nothing to do");
    return;
  }
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const tokenizer = await import(`${SERVER_DIR}/src/services/searchTokenizer.ts`);
  const pg = createRequire(`${SERVER_DIR}/package.json`)("pg");
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const started = Date.now();
  try {
    const counts = await backfillSearchText({ client, tokenizer, ...options });
    console.log(
      `[backfill-search-text] done in ${((Date.now() - started) / 1000).toFixed(1)}s: ${counts.updated} ${options.dryRun ? "would be updated (dry run)" : "updated"}, `
      + `${counts.current} already current, ${counts.other} left alone (another writer's text)`
      + (counts.raced > 0 ? `, ${counts.raced} changed meanwhile (kept)` : ""),
    );
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[backfill-search-text] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
