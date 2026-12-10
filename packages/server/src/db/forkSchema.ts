// This fork's own tables (selfhost/README.md, "内部定制"). Not in schema.ts and not drizzle
// migrations: drizzle-kit never sees this file, and the tables are created by the fork's deploy
// step selfhost/scripts/fork-steps/20-feishu-admissions.sql, which must stay in step with it.
import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const FEISHU_ADMISSION_STATUSES = ["pending", "approved", "rejected"] as const;
export type FeishuAdmissionStatus = typeof FEISHU_ADMISSION_STATUSES[number];

/** services/feishuAdmission.ts: one row per Feishu person who signed in without an account. */
export const forkFeishuAdmissions = pgTable("fork_feishu_admissions", {
  unionId: text("union_id").primaryKey(),
  openId: text("open_id"),
  name: text("name"),
  email: text("email"),
  avatarUrl: text("avatar_url"),
  status: text("status", { enum: FEISHU_ADMISSION_STATUSES }).notNull().default("pending"),
  requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
  lastRequestedAt: timestamp("last_requested_at", { withTimezone: true }).notNull().defaultNow(),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  decidedBy: uuid("decided_by"),
  preallowedEmail: text("preallowed_email"),
}, (table) => [
  index("idx_fork_feishu_admissions_status").on(table.status, table.lastRequestedAt),
]);

/** Emails an admin let in ahead of time (lower-case). */
export const forkFeishuPreallowedEmails = pgTable("fork_feishu_preallowed_emails", {
  email: text("email").primaryKey(),
  addedBy: uuid("added_by"),
  addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  usedByUnionId: text("used_by_union_id"),
});
