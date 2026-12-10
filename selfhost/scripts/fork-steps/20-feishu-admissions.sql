-- Feishu sign-in needs an admin's approval (packages/server/src/services/feishuAdmission.ts).
-- Tables: packages/server/src/db/forkSchema.ts. Safe to run again: it runs on every deploy.
-- Not replicated to RisingWave: its publication lists its tables one by one.

-- One row per Feishu person (union_id) who signed in without an account: their request, then
-- the admin's decision. An approved row lets their next sign-in make the account.
CREATE TABLE IF NOT EXISTS fork_feishu_admissions (
  union_id text PRIMARY KEY,
  open_id text,
  name text,
  email text,
  avatar_url text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  last_requested_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by uuid,
  -- The pre-allowed email that let this person straight in, when that is how it was approved.
  preallowed_email text
);

CREATE INDEX IF NOT EXISTS idx_fork_feishu_admissions_status ON fork_feishu_admissions (status, last_requested_at DESC);

-- Emails an admin let in ahead of time: the Feishu person with this email gets an account at
-- their first sign-in, no request. Stored lower-case.
CREATE TABLE IF NOT EXISTS fork_feishu_preallowed_emails (
  email text PRIMARY KEY,
  added_by uuid,
  added_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz,
  used_by_union_id text
);
