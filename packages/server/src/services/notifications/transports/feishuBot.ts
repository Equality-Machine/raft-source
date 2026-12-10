/**
 * This fork: the Feishu bot as one more notification transport (services/feishuBot.ts), for the
 * internal Raft only (isFeishuBotNotificationsEnabled: RAFT_INTERNAL, the Feishu app and
 * FEISHU_BOT_NOTIFICATIONS=on). The dispatcher (dispatcher.ts) hands it what it already decided
 * and rendered for every other transport: the policy (mute, Do Not Disturb, levels), the
 * redacted push text (the account's preview setting), and the send ledger (one card per outbox
 * row and person, whatever retries happen).
 *
 * Who gets a card: a receiver whose decision is `notify`, who signed in with Feishu (a
 * `user_auth_identities` row with provider `feishu`, union_id as provider_user_id), and who is
 * not using Raft right now: no desktop app and no browser tab of theirs had input within the
 * active window (presence.ts). Someone reading Raft sees the message there; the card is for
 * everyone else. A presence lookup that failed sends (fail open, like the rest of the pipeline).
 *
 * The transport never throws into the dispatcher's other sends: the dispatcher runs it in its
 * own lane and only counts what it did (counts.feishuBot, logged failures).
 */
import { and, eq, inArray } from "drizzle-orm";
import { getDb, type DatabaseExecutor } from "../../../db/index";
import { userAuthIdentities } from "../../../db/schema";
import { isFeishuBotNotificationsEnabled, sendFeishuCardToUnionId, type FeishuCardInput } from "../../feishuBot";
import { isPresenceActive } from "../presence";
import type { BuiltNotification, ExternalSendResult, NotificationUserPresence } from "../types";

export { isFeishuBotNotificationsEnabled };

/** Ids per IN list. */
const ID_CHUNK = 1_000;
export const FEISHU_BOT_BUTTON_LABEL = "在 Raft 中查看";

/** Each user's Feishu union_id, for those who have one (one query per ID_CHUNK users). */
export async function loadFeishuUnionIds(
  userIds: readonly string[],
  executor: DatabaseExecutor = getDb(),
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const unique = [...new Set(userIds)];
  for (let start = 0; start < unique.length; start += ID_CHUNK) {
    const chunk = unique.slice(start, start + ID_CHUNK);
    const rows = await executor.select({ userId: userAuthIdentities.userId, unionId: userAuthIdentities.providerUserId })
      .from(userAuthIdentities)
      .where(and(eq(userAuthIdentities.provider, "feishu"), inArray(userAuthIdentities.userId, chunk)));
    for (const row of rows) result.set(row.userId, row.unionId);
  }
  return result;
}

/** The person is using Raft now (a desktop app or browser tab of theirs had input in the active window). */
export function feishuBotSkippedForPresence(presence: NotificationUserPresence | undefined, now: number): boolean {
  if (!presence) return false;
  return isPresenceActive(presence.desktop, now) || isPresenceActive(presence.web, now);
}

/** The card for one built notification: the same title, context and (redacted) text as a Web Push. */
export function feishuBotCard(built: BuiltNotification, appUrl: string): FeishuCardInput {
  const title = built.push.subtitle ? `${built.push.title} · ${built.push.subtitle}` : built.push.title;
  return {
    title,
    body: built.push.body,
    // The envelope's open target, as Web Push opens it (an App's detail too).
    url: `${appUrl}${built.envelope.url || built.routeUrl}`,
    buttonLabel: FEISHU_BOT_BUTTON_LABEL,
  };
}

export const feishuBotTransport = {
  isConfigured(): boolean {
    return isFeishuBotNotificationsEnabled();
  },

  /** One card; throws FeishuBotError when Feishu refuses it. `rowId` makes Feishu drop a duplicate send. */
  async send(unionId: string, built: BuiltNotification, appUrl: string, rowId: string): Promise<ExternalSendResult> {
    if (!isFeishuBotNotificationsEnabled()) return { status: "skipped", reason: "provider_not_configured" };
    await sendFeishuCardToUnionId(unionId, feishuBotCard(built, appUrl), { dedupeKey: `raft-${rowId}` });
    return { status: "sent" };
  },
};
