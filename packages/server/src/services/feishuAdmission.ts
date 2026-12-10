// This fork: who may get an account on the internal Raft (config/raftInternal.ts). The Raft
// License (Part I §3) wants every Human User Account created or invited by an administrator,
// so a Feishu sign-in no longer makes one by itself:
//
// - Someone who already has an account signs in as before (existing accounts count as approved).
// - A Feishu person without one gets no account: their sign-in records a request (union_id,
//   open_id, name, email, avatar) and they are told to wait for an admin. An owner or admin
//   approves or rejects it (routes/feishuAdmissions.ts, Settings → Administration and the server
//   menu's "Add members"); after an approval their next sign-in makes the account, and
//   AUTO_JOIN_SERVER_SLUG (services/autoJoinServer.ts) puts them into the Server.
// - An admin can also let an email in ahead of time: the Feishu person with that email gets an
//   account at their first sign-in, without a request.
// - A Feishu email that already belongs to an account is not linked by a password prompt any
//   more: the person is told to ask an admin (who can link it with PASSWORD_LOGIN=on).
//
// Checked where a social sign-in finds no account (userService.findExistingSocialLoginUser),
// which every sign-in path goes through (web callback, Raft Desktop's loopback, the apps), and
// again inside the transaction that creates the account (userService.createSocialUser).
// With RAFT_INTERNAL off nothing here runs. Tables: db/forkSchema.ts.
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { isRaftInternal } from "../config/raftInternal";
import { getDb, type DatabaseExecutor } from "../db/index";
import { forkFeishuAdmissions, forkFeishuPreallowedEmails, type FeishuAdmissionStatus } from "../db/forkSchema";
import { userAuthIdentities } from "../db/schema";
import { FEISHU_PLACEHOLDER_EMAIL_DOMAIN } from "./feishuAuth";
import type { SocialAuthProfile } from "./socialAuthService";

export const FEISHU_ADMISSION_PENDING_CODE = "feishu_admission_pending";
export const FEISHU_ADMISSION_REJECTED_CODE = "feishu_admission_rejected";
export const FEISHU_ADMISSION_EMAIL_TAKEN_CODE = "feishu_admission_email_taken";
export const FEISHU_ADMISSION_CLOSED_CODE = "feishu_admission_closed";

export type FeishuAdmissionRefusalCode =
  | typeof FEISHU_ADMISSION_PENDING_CODE
  | typeof FEISHU_ADMISSION_REJECTED_CODE
  | typeof FEISHU_ADMISSION_EMAIL_TAKEN_CODE
  | typeof FEISHU_ADMISSION_CLOSED_CODE;

const SENTENCES: Record<FeishuAdmissionRefusalCode, string> = {
  [FEISHU_ADMISSION_PENDING_CODE]: "Your request to join was sent. Sign in again once an admin approves it.",
  [FEISHU_ADMISSION_REJECTED_CODE]: "An admin did not approve your request to join. Ask an admin if you think this is a mistake.",
  [FEISHU_ADMISSION_EMAIL_TAKEN_CODE]: "An account with your Feishu email already exists. Ask an admin to connect Feishu to it.",
  [FEISHU_ADMISSION_CLOSED_CODE]: "New accounts here are only made through Feishu sign-in with an admin's approval.",
};

/**
 * A sign-in that may not make an account (yet). `code` is what the client is told (the web's
 * callback page and Raft Desktop show their own sentence for it).
 */
export class FeishuAdmissionError extends Error {
  constructor(readonly code: FeishuAdmissionRefusalCode) {
    super(SENTENCES[code]);
    this.name = "FeishuAdmissionError";
  }
}

/** Whether new social accounts need an admin's approval here. */
export function feishuAdmissionRequired(): boolean {
  return isRaftInternal();
}

export function normalizeAdmissionEmail(email: string | null | undefined): string | null {
  const trimmed = email?.trim().toLowerCase() ?? "";
  if (!trimmed || trimmed.endsWith(`@${FEISHU_PLACEHOLDER_EMAIL_DOMAIN}`)) return null;
  return trimmed;
}

/** Feishu's open_id for this app, when the profile carried it (services/feishuAuth.ts). */
function openIdOf(profile: SocialAuthProfile): string | null {
  return (profile as SocialAuthProfile & { feishuOpenId?: string | null }).feishuOpenId ?? null;
}

/** For userService.findExistingSocialLoginUser: an email of an existing account is not linked here. */
export function refuseEmailConflict(): never {
  throw new FeishuAdmissionError(FEISHU_ADMISSION_EMAIL_TAKEN_CODE);
}

/**
 * A sign-in found no account for this person: let it go on to make one only when an admin
 * approved them, or let their email in ahead of time. Otherwise record (or refresh) their request
 * and throw FeishuAdmissionError. The request is committed before the throw.
 */
export async function admitNewSocialAccount(profile: SocialAuthProfile, db: DatabaseExecutor = getDb()): Promise<void> {
  if (!feishuAdmissionRequired()) return;
  if (profile.provider !== "feishu") throw new FeishuAdmissionError(FEISHU_ADMISSION_CLOSED_CODE);
  const unionId = profile.providerUserId;
  const email = normalizeAdmissionEmail(profile.email);
  const fields = {
    openId: openIdOf(profile),
    name: profile.displayName?.trim() || null,
    email: profile.email.trim().toLowerCase(),
    avatarUrl: profile.avatarUrl ?? null,
  };

  const outcome = await db.transaction(async (tx): Promise<FeishuAdmissionStatus | "preallowed"> => {
    const [existing] = await tx.select({ status: forkFeishuAdmissions.status })
      .from(forkFeishuAdmissions)
      .where(eq(forkFeishuAdmissions.unionId, unionId))
      .for("update");
    if (existing?.status === "approved") return "approved";

    const [preallowed] = email
      ? await tx.select().from(forkFeishuPreallowedEmails).where(eq(forkFeishuPreallowedEmails.email, email)).for("update")
      : [];
    // An admin's "reject" (or "withdraw approval") on this person stands over an email let in
    // ahead of time; and an email lets in one Feishu account, the first that used it.
    const preallowApplies = !!preallowed && existing?.status !== "rejected"
      && (!preallowed.usedByUnionId || preallowed.usedByUnionId === unionId);
    if (preallowed && preallowApplies) {
      const now = new Date();
      await tx.insert(forkFeishuAdmissions).values({
        unionId,
        ...fields,
        status: "approved",
        decidedAt: now,
        decidedBy: preallowed.addedBy,
        preallowedEmail: preallowed.email,
      }).onConflictDoUpdate({
        target: forkFeishuAdmissions.unionId,
        set: { ...fields, status: "approved", lastRequestedAt: now, decidedAt: now, decidedBy: preallowed.addedBy, preallowedEmail: preallowed.email },
      });
      await tx.update(forkFeishuPreallowedEmails)
        .set({ usedAt: now, usedByUnionId: unionId })
        .where(eq(forkFeishuPreallowedEmails.email, preallowed.email));
      return "preallowed";
    }

    if (existing) {
      await tx.update(forkFeishuAdmissions)
        .set({ ...fields, lastRequestedAt: new Date() })
        .where(eq(forkFeishuAdmissions.unionId, unionId));
      return existing.status;
    }
    await tx.insert(forkFeishuAdmissions).values({ unionId, ...fields, status: "pending" });
    return "pending";
  });

  if (outcome === "approved" || outcome === "preallowed") return;
  if (outcome === "rejected") throw new FeishuAdmissionError(FEISHU_ADMISSION_REJECTED_CODE);
  console.info(`[feishu-admission] request from ${unionId} is waiting for an admin`);
  throw new FeishuAdmissionError(FEISHU_ADMISSION_PENDING_CODE);
}

/** In the transaction that makes the account (userService.createSocialUser): approved, or refused. */
export async function assertNewSocialAccountAdmittedTx(tx: DatabaseExecutor, profile: SocialAuthProfile): Promise<void> {
  if (!feishuAdmissionRequired()) return;
  if (profile.provider !== "feishu") throw new FeishuAdmissionError(FEISHU_ADMISSION_CLOSED_CODE);
  const [row] = await tx.select({ status: forkFeishuAdmissions.status })
    .from(forkFeishuAdmissions)
    .where(eq(forkFeishuAdmissions.unionId, profile.providerUserId));
  if (row?.status === "approved") return;
  throw new FeishuAdmissionError(row?.status === "rejected" ? FEISHU_ADMISSION_REJECTED_CODE : FEISHU_ADMISSION_PENDING_CODE);
}

// ── What an owner or admin sees and decides (routes/feishuAdmissions.ts) ──

export interface FeishuAdmissionRequestView {
  unionId: string;
  openId: string | null;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
  status: FeishuAdmissionStatus;
  requestedAt: string;
  lastRequestedAt: string;
  decidedAt: string | null;
  /** Let in by this pre-allowed email rather than a request. */
  preallowedEmail: string | null;
  /** The account their sign-in made, once there is one. */
  accountUserId: string | null;
}

export interface FeishuPreallowedEmailView {
  email: string;
  addedAt: string;
  usedAt: string | null;
}

const STATUS_ORDER = sql`CASE ${forkFeishuAdmissions.status} WHEN 'pending' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END`;
const LIST_LIMIT = 500;

export async function listFeishuAdmissions(db: DatabaseExecutor = getDb()): Promise<{
  requests: FeishuAdmissionRequestView[];
  preallowed: FeishuPreallowedEmailView[];
}> {
  const rows = await db.select({
    admission: forkFeishuAdmissions,
    accountUserId: userAuthIdentities.userId,
  })
    .from(forkFeishuAdmissions)
    .leftJoin(userAuthIdentities, and(
      eq(userAuthIdentities.provider, "feishu"),
      eq(userAuthIdentities.providerUserId, forkFeishuAdmissions.unionId),
    ))
    .orderBy(STATUS_ORDER, desc(forkFeishuAdmissions.lastRequestedAt))
    .limit(LIST_LIMIT);
  const preallowed = await db.select().from(forkFeishuPreallowedEmails)
    .orderBy(asc(forkFeishuPreallowedEmails.usedAt), desc(forkFeishuPreallowedEmails.addedAt))
    .limit(LIST_LIMIT);
  return {
    requests: rows.map(({ admission, accountUserId }) => ({
      unionId: admission.unionId,
      openId: admission.openId,
      name: admission.name,
      email: normalizeAdmissionEmail(admission.email),
      avatarUrl: admission.avatarUrl,
      status: admission.status,
      requestedAt: admission.requestedAt.toISOString(),
      lastRequestedAt: admission.lastRequestedAt.toISOString(),
      decidedAt: admission.decidedAt?.toISOString() ?? null,
      preallowedEmail: admission.preallowedEmail,
      accountUserId: accountUserId ?? null,
    })),
    preallowed: preallowed.map((row) => ({
      email: row.email,
      addedAt: row.addedAt.toISOString(),
      usedAt: row.usedAt?.toISOString() ?? null,
    })),
  };
}

/** Approve or reject one request. False when there is no request from that person. */
export async function decideFeishuAdmission(
  unionId: string,
  decision: Exclude<FeishuAdmissionStatus, "pending">,
  adminUserId: string,
  db: DatabaseExecutor = getDb(),
): Promise<boolean> {
  const updated = await db.update(forkFeishuAdmissions)
    .set({ status: decision, decidedAt: new Date(), decidedBy: adminUserId })
    .where(eq(forkFeishuAdmissions.unionId, unionId))
    .returning({ unionId: forkFeishuAdmissions.unionId });
  return updated.length > 0;
}

/** Let an email in ahead of time (idempotent). The email must already be normalized. */
export async function preallowFeishuEmail(email: string, adminUserId: string, db: DatabaseExecutor = getDb()): Promise<void> {
  await db.insert(forkFeishuPreallowedEmails)
    .values({ email, addedBy: adminUserId })
    .onConflictDoNothing({ target: forkFeishuPreallowedEmails.email });
}

/** Take a pre-allowed email back. An account it already let in stays. False when it was not there. */
export async function removePreallowedFeishuEmail(email: string, db: DatabaseExecutor = getDb()): Promise<boolean> {
  const removed = await db.delete(forkFeishuPreallowedEmails)
    .where(eq(forkFeishuPreallowedEmails.email, email))
    .returning({ email: forkFeishuPreallowedEmails.email });
  return removed.length > 0;
}
