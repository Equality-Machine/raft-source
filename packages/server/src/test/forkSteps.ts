// This fork: the fork's own tables are made by its deploy steps (selfhost/scripts/fork-steps/*.sql,
// run by selfhost/scripts/migrate.mjs), not by drizzle migrations, so the test database's template
// lacks them. A test that needs one runs the same SQL file here.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { getDb } from "../db/index";

const FORK_STEPS_DIR = fileURLToPath(new URL("../../../../selfhost/scripts/fork-steps/", import.meta.url));

/** Run one fork step (e.g. "20-feishu-admissions.sql") on the test database, statement by statement. */
export async function applyForkStep(file: string): Promise<void> {
  const text = readFileSync(`${FORK_STEPS_DIR}${file}`, "utf8")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  for (const statement of text.split(";").map((part) => part.trim()).filter(Boolean)) {
    await getDb().execute(sql.raw(statement));
  }
}
