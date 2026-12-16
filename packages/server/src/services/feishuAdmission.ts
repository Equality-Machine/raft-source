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
//
// PR-E (selfhost/README.md, "飞书机器人通知" and "成员闭环"):
// - A new request (or one still waiting after ADMISSION_REMINDER_AFTER_MS) sends the Server's
//   owners and admins a Feishu card (services/feishuBot.ts); an answer sends the person one.
// - The list says whether each person with an account is still in the Server, and also names
//   Feishu people removed from it who never had a request (accounts from before admissions).
// - readmitFeishuMember brings a removed person back as a member (an admin's direct add).
import { and, asc, desc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { getConfiguredAppUrl } from "../config/appUrl";
import { isRaftInternal } from "../config/raftInternal";
import { getDb, type DatabaseExecutor } from "../db/index";
import { forkFeishuAdmissions, forkFeishuPreallowedEmails, type FeishuAdmissionStatus } from "../db/forkSchema";
import { serverMembers, serverMembershipDepartures, servers, userAuthIdentities, users } from "../db/schema";
import { autoJoinServerSlug } from "./autoJoinServer";
import { FEISHU_PLACEHOLDER_EMAIL_DOMAIN } from "./feishuAuth";
import { isFeishuBotNotificationsEnabled, notifyFeishuInBackground, runFeishuBotTaskInBackground, type FeishuCardInput } from "./feishuBot";
import { acquireServerLock, SERVER_MEMBERSHIP_ADMISSION_LOCK_NAMESPACE } from "./planService";
import * as serverService from "./serverService";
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

const ON = /^(?:on|1|true|yes)$/iu;

/**
 * This fork: FEISHU_AUTO_APPROVE=on lets any Feishu member of the configured company tenant
 * (FEISHU_TENANT_KEY) create an account and join on first sign-in without waiting for an admin.
 * Refuses to auto-approve when FEISHU_TENANT_KEY is unset so external tenants can never slip in.
 * An explicit admin "reject" still stands over auto-approve.
 */
export function isFeishuAutoApproveEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isRaftInternal(env)
    && ON.test(env.FEISHU_AUTO_APPROVE?.trim() ?? "")
    && !!env.FEISHU_TENANT_KEY?.trim();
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

  // `remind`: the owners and admins hear of this request now (a new one, or one still waiting long after the last time).
  const { outcome, remind } = await db.transaction(async (tx): Promise<{ outcome: FeishuAdmissionStatus | "preallowed"; remind: boolean }> => {
    const [existing] = await tx.select({ status: forkFeishuAdmissions.status, lastRequestedAt: forkFeishuAdmissions.lastRequestedAt })
      .from(forkFeishuAdmissions)
      .where(eq(forkFeishuAdmissions.unionId, unionId))
      .for("update");
    if (existing?.status === "approved") return { outcome: "approved", remind: false };

    if (isFeishuAutoApproveEnabled() && existing?.status !== "rejected") {
      const now = new Date();
      await tx.insert(forkFeishuAdmissions).values({
        unionId,
        ...fields,
        status: "approved",
        decidedAt: now,
        decidedBy: null,
        preallowedEmail: null,
      }).onConflictDoUpdate({
        target: forkFeishuAdmissions.unionId,
        set: { ...fields, status: "approved", lastRequestedAt: now, decidedAt: now, decidedBy: null },
      });
      return { outcome: "approved", remind: false };
    }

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
      return { outcome: "preallowed", remind: false };
    }

    if (existing) {
      const now = new Date();
      await tx.update(forkFeishuAdmissions)
        .set({ ...fields, lastRequestedAt: now })
        .where(eq(forkFeishuAdmissions.unionId, unionId));
      // Signing in again and again while waiting does not ping the admins each time.
      const remind = existing.status === "pending"
        && now.getTime() - existing.lastRequestedAt.getTime() >= ADMISSION_REMINDER_AFTER_MS;
      return { outcome: existing.status, remind };
    }
    await tx.insert(forkFeishuAdmissions).values({ unionId, ...fields, status: "pending" });
    return { outcome: "pending", remind: true };
  });

  if (outcome === "approved" || outcome === "preallowed") return;
  if (outcome === "rejected") throw new FeishuAdmissionError(FEISHU_ADMISSION_REJECTED_CODE);
  console.info(`[feishu-admission] request from ${unionId} is waiting for an admin`);
  if (remind) notifyAdmissionAnswerersInBackground({ unionId, name: fields.name, email: normalizeAdmissionEmail(fields.email) });
  throw new FeishuAdmissionError(FEISHU_ADMISSION_PENDING_CODE);
}

// ── Feishu cards about requests (services/feishuBot.ts; nothing is sent unless the bot is on) ──

/** A request still waiting this long since the person last asked reminds the admins at their next sign-in. */
export const ADMISSION_REMINDER_AFTER_MS = 12 * 60 * 60 * 1000;

/**
 * The Server whose owners and admins answer requests: AUTO_JOIN_SERVER_SLUG's (routes/feishuAdmissions.ts
 * answers there only), or, without it, every Server (the internal Raft has one).
 */
async function admissionAnswerers(db: DatabaseExecutor): Promise<{ slug: string | null; unionIds: string[] }> {
  const slug = autoJoinServerSlug();
  const rows = await db.select({ slug: servers.slug, unionId: userAuthIdentities.providerUserId })
    .from(serverMembers)
    .innerJoin(servers, and(eq(servers.id, serverMembers.serverId), isNull(servers.deletedAt)))
    .innerJoin(users, and(eq(users.id, serverMembers.userId), isNull(users.retiredAt)))
    .innerJoin(userAuthIdentities, and(eq(userAuthIdentities.userId, serverMembers.userId), eq(userAuthIdentities.provider, "feishu")))
    .where(and(
      inArray(serverMembers.role, ["owner", "admin"]),
      slug ? eq(servers.slug, slug) : undefined,
    ))
    .limit(LIST_LIMIT);
  return { slug: slug ?? rows[0]?.slug ?? null, unionIds: [...new Set(rows.map((row) => row.unionId))] };
}

/** Where a card's button goes: APP_URL + path, or null when APP_URL is not configured (no card then). */
function appLink(path: string): string | null {
  const appUrl = getConfiguredAppUrl();
  return appUrl ? `${appUrl}${path}` : null;
}

/** A new request: a card to every owner and admin who signs in with Feishu. Never throws, never waits. */
export function notifyAdmissionAnswerersInBackground(
  request: { unionId: string; name: string | null; email: string | null },
  db: DatabaseExecutor = getDb(),
): void {
  if (!isFeishuBotNotificationsEnabled()) return;
  runFeishuBotTaskInBackground(async () => {
    const { slug, unionIds } = await admissionAnswerers(db);
    const url = appLink(slug ? `/s/${encodeURIComponent(slug)}/settings/administration` : "/");
    if (!url || unionIds.length === 0) {
      console.warn(`[feishu-admission] no card about ${request.unionId}: ${url ? "no owner or admin signs in with Feishu" : "APP_URL is not set"}`);
      return;
    }
    const who = request.name?.trim() || request.email || "有人";
    notifyFeishuInBackground(unionIds, {
      title: `新的加入申请：${who}`,
      body: `${who}${request.email && request.email !== who ? `（${request.email}）` : ""} 用飞书登录了 Raft，正在等待管理员批准。`,
      url,
      buttonLabel: "去处理申请",
      template: "orange",
    }, "[feishu-admission]");
  }, "[feishu-admission]");
}

/** What the person who asked is told by card: approved, rejected, or brought back into the Server. */
export function notifyFeishuApplicantInBackground(unionId: string, answer: "approved" | "rejected" | "rejoined", serverSlug?: string | null): void {
  if (!isFeishuBotNotificationsEnabled()) return;
  const url = appLink(answer === "rejoined" && serverSlug ? `/s/${encodeURIComponent(serverSlug)}` : "/");
  if (!url) {
    console.warn(`[feishu-admission] no card to ${unionId}: APP_URL is not set`);
    return;
  }
  const cards: Record<typeof answer, FeishuCardInput> = {
    approved: {
      title: "你加入 Raft 的申请已通过",
      body: "管理员批准了你的申请。再用飞书登录一次，就会为你开好账号。",
      url,
      buttonLabel: "登录 Raft",
      template: "green",
    },
    rejected: {
      title: "你加入 Raft 的申请没有通过",
      body: "管理员没有批准你的申请。如果你觉得有误，请联系管理员。",
      url,
      buttonLabel: "打开 Raft",
      template: "red",
    },
    rejoined: {
      title: "你已重新加入 Raft",
      body: "管理员把你重新加回了工作区。用飞书登录即可继续使用。",
      url,
      buttonLabel: "打开 Raft",
      template: "green",
    },
  };
  notifyFeishuInBackground([unionId], cards[answer], "[feishu-admission]");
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
  /** With a Server to look at (listFeishuAdmissions(serverId)) and an account: whether they are in it now. */
  inServer?: boolean;
  /** …and whether an owner or admin removed them from it (POST /:unionId/rejoin brings them back). */
  removedFromServer?: boolean;
}

/** A Feishu person removed from the Server who has no request row (an account from before admissions). */
export interface FeishuRemovedMemberView {
  unionId: string;
  userId: string;
  name: string | null;
  email: string | null;
  avatarUrl: string | null;
  removedAt: string;
}

export interface FeishuPreallowedEmailView {
  email: string;
  addedAt: string;
  usedAt: string | null;
}

const STATUS_ORDER = sql`CASE ${forkFeishuAdmissions.status} WHEN 'pending' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END`;
const LIST_LIMIT = 500;

/**
 * The requests (pending first) and the pre-allowed emails. With `serverId`, each request with an
 * account also says whether that person is in the Server now (inServer, removedFromServer), and
 * `removedMembers` lists the Feishu people removed from it who have no request.
 */
export async function listFeishuAdmissions(serverId?: string | null, db: DatabaseExecutor = getDb()): Promise<{
  requests: FeishuAdmissionRequestView[];
  preallowed: FeishuPreallowedEmailView[];
  removedMembers?: FeishuRemovedMemberView[];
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
  const accountIds = rows.map((row) => row.accountUserId).filter((id): id is string => !!id);
  const [members, departures, removedMembers] = serverId
    ? await Promise.all([
      accountIds.length === 0 ? [] : db.select({ userId: serverMembers.userId }).from(serverMembers)
        .where(and(eq(serverMembers.serverId, serverId), inArray(serverMembers.userId, accountIds))),
      accountIds.length === 0 ? [] : db.select({ userId: serverMembershipDepartures.userId, reason: serverMembershipDepartures.reason })
        .from(serverMembershipDepartures)
        .where(and(eq(serverMembershipDepartures.serverId, serverId), inArray(serverMembershipDepartures.userId, accountIds))),
      listRemovedFeishuMembersWithoutRequest(serverId, db),
    ])
    : [[], [], null];
  const inServer = new Set(members.map((row) => row.userId));
  const removed = new Set(departures.filter((row) => row.reason === "removed").map((row) => row.userId));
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
      ...(serverId && accountUserId ? {
        inServer: inServer.has(accountUserId),
        removedFromServer: !inServer.has(accountUserId) && removed.has(accountUserId),
      } : {}),
    })),
    preallowed: preallowed.map((row) => ({
      email: row.email,
      addedAt: row.addedAt.toISOString(),
      usedAt: row.usedAt?.toISOString() ?? null,
    })),
    ...(removedMembers ? { removedMembers } : {}),
  };
}

/** Feishu people an owner or admin removed from `serverId`, not back since, who have no request row. */
async function listRemovedFeishuMembersWithoutRequest(serverId: string, db: DatabaseExecutor): Promise<FeishuRemovedMemberView[]> {
  const rows = await db.select({
    unionId: userAuthIdentities.providerUserId,
    userId: users.id,
    name: users.name,
    displayName: users.displayName,
    email: users.email,
    avatarUrl: users.avatarUrl,
    removedAt: serverMembershipDepartures.departedAt,
  })
    .from(serverMembershipDepartures)
    .innerJoin(users, and(eq(users.id, serverMembershipDepartures.userId), isNull(users.retiredAt)))
    .innerJoin(userAuthIdentities, and(eq(userAuthIdentities.userId, users.id), eq(userAuthIdentities.provider, "feishu")))
    .where(and(
      eq(serverMembershipDepartures.serverId, serverId),
      eq(serverMembershipDepartures.reason, "removed"),
      notExists(db.select({ unionId: forkFeishuAdmissions.unionId }).from(forkFeishuAdmissions)
        .where(eq(forkFeishuAdmissions.unionId, userAuthIdentities.providerUserId))),
      notExists(db.select({ userId: serverMembers.userId }).from(serverMembers)
        .where(and(eq(serverMembers.serverId, serverId), eq(serverMembers.userId, users.id)))),
    ))
    .orderBy(desc(serverMembershipDepartures.departedAt))
    .limit(LIST_LIMIT);
  return rows.map((row) => ({
    unionId: row.unionId,
    userId: row.userId,
    name: row.displayName?.trim() || row.name || null,
    email: normalizeAdmissionEmail(row.email),
    avatarUrl: row.avatarUrl,
    removedAt: row.removedAt.toISOString(),
  }));
}

/** Approve or reject one request: the request as decided, or null when there is no request from that person. */
export async function decideFeishuAdmission(
  unionId: string,
  decision: Exclude<FeishuAdmissionStatus, "pending">,
  adminUserId: string,
  db: DatabaseExecutor = getDb(),
): Promise<{ unionId: string; name: string | null; email: string | null } | null> {
  const [updated] = await db.update(forkFeishuAdmissions)
    .set({ status: decision, decidedAt: new Date(), decidedBy: adminUserId })
    .where(eq(forkFeishuAdmissions.unionId, unionId))
    .returning({ unionId: forkFeishuAdmissions.unionId, name: forkFeishuAdmissions.name, email: forkFeishuAdmissions.email });
  return updated ? { ...updated, email: normalizeAdmissionEmail(updated.email) } : null;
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

// ── Bringing a removed person back (POST /api/servers/:id/feishu-admissions/:unionId/rejoin) ──

export type FeishuRejoinOutcome =
  | { kind: "rejoined"; userId: string; name: string | null }
  /** They are in the Server already (any role): nothing changed. */
  | { kind: "already_member"; userId: string }
  /** No account signs in with this union_id (yet). */
  | { kind: "no_account" };

/**
 * An owner or admin adds a Feishu person with an account back to `serverId` as a member: the
 * direct add an invite would make (serverService.addMember, which also clears their `removed`
 * departure row, so AUTO_JOIN_SERVER_SLUG takes them in again at later sign-ins). Under the Server's
 * admission lock, like every other way in. The deployment's user limit still holds:
 * DeploymentUserLimitError comes through to the caller.
 */
export async function readmitFeishuMember(
  serverId: string,
  unionId: string,
  adminUserId: string,
  db: DatabaseExecutor = getDb(),
): Promise<FeishuRejoinOutcome> {
  const [account] = await db.select({ userId: users.id, name: users.name, displayName: users.displayName })
    .from(userAuthIdentities)
    .innerJoin(users, and(eq(users.id, userAuthIdentities.userId), isNull(users.retiredAt)))
    .where(and(eq(userAuthIdentities.provider, "feishu"), eq(userAuthIdentities.providerUserId, unionId)));
  if (!account) return { kind: "no_account" };
  return db.transaction(async (tx): Promise<FeishuRejoinOutcome> => {
    await acquireServerLock(tx, serverId, SERVER_MEMBERSHIP_ADMISSION_LOCK_NAMESPACE);
    const role = await serverService.lockServerMembershipForAdmission(tx, serverId, account.userId);
    if (role) return { kind: "already_member", userId: account.userId };
    const added = await serverService.addMember(serverId, account.userId, "member", {
      executor: tx,
      agreementAudit: { actorUserId: adminUserId, source: "admin-add" },
    });
    return added
      ? { kind: "rejoined", userId: account.userId, name: account.displayName?.trim() || account.name || null }
      : { kind: "already_member", userId: account.userId };
  });
}
