/**
 * This fork: the internal Raft's Feishu bot as a notification transport (transports/feishuBot.ts),
 * end to end through the dispatcher against a real (PGlite) database: enqueue -> claim -> policy ->
 * presence -> a card to the receiver's Feishu union_id. Feishu itself is a stubbed fetch.
 */
import { dbTest as test } from "../../test/integration/dbTest";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import type { Server as SocketServer } from "socket.io";
import { getDb } from "../../db/index";
import { channelHumans, channels, messages, notificationOutbox, serverMembers, servers, userAuthIdentities, users } from "../../db/schema";
import { __resetFeishuBotForTests, __setFeishuBotRuntimeForTests } from "../feishuBot";
import { __resetNotificationBadgesForTests } from "./badge";
import {
  __resetNotificationDispatchRuntimeForTests,
  __resetNotificationSendLedgerForTests,
  __setNotificationDispatchRuntimeForTests,
  registerNotificationSocketServer,
} from "./dispatcher";
import { enqueueNotificationRows, type NotificationEnqueueRow } from "./enqueue";
import { __resetNotificationPresenceForTests, recordPresenceActivity } from "./presence";
import { feishuBotCard, feishuBotSkippedForPresence } from "./transports/feishuBot";
import type { BuiltNotification } from "./types";

process.env.JWT_SECRET ||= "notification-dispatcher-test-secret";

const APP_URL = "https://raft.corp.test";
const MESSAGE_URL = "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=union_id";
const ENV_KEYS = ["APP_URL", "RAFT_INTERNAL", "FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_BOT_NOTIFICATIONS"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

let scheduled: Array<() => Promise<void>> = [];
let cards: Array<{ unionId: string; uuid: unknown; title: string; body: string; url: string }> = [];
let sendAnswer: () => Record<string, unknown> = () => ({ code: 0, data: { message_id: "om_1" } });
const fakeIo = {
  to: () => ({ emit: () => {} }),
  timeout: () => ({ to: () => ({ emit: (_event: string, _payload: unknown, ack: (err: Error | null, responses: unknown[]) => void) => queueMicrotask(() => ack(null, [{ received: true, socketId: "default" }])) }) }),
} as unknown as SocketServer;

beforeEach(() => {
  scheduled = [];
  cards = [];
  sendAnswer = () => ({ code: 0, data: { message_id: "om_1" } });
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.APP_URL = APP_URL;
  process.env.RAFT_INTERNAL = "on";
  process.env.FEISHU_APP_ID = "cli_bot";
  process.env.FEISHU_APP_SECRET = "secret_bot";
  process.env.FEISHU_BOT_NOTIFICATIONS = "on";
  __resetNotificationPresenceForTests();
  __resetNotificationBadgesForTests();
  __resetNotificationSendLedgerForTests();
  __resetFeishuBotForTests();
  __setFeishuBotRuntimeForTests({
    fetch: async (url, init) => {
      if (url.includes("tenant_access_token")) return Response.json({ code: 0, tenant_access_token: "t-1", expire: 7200 });
      assert.equal(url, MESSAGE_URL);
      const body = JSON.parse(String(init?.body)) as { receive_id: string; uuid?: string; content: string };
      const card = JSON.parse(body.content) as { header: { title: { content: string } }; elements: Array<{ tag: string; text?: { content: string }; actions?: Array<{ url: string }> }> };
      cards.push({
        unionId: body.receive_id,
        uuid: body.uuid,
        title: card.header.title.content,
        body: card.elements.find((element) => element.tag === "div")?.text?.content ?? "",
        url: card.elements.find((element) => element.tag === "action")?.actions?.[0]?.url ?? "",
      });
      return Response.json(sendAnswer());
    },
  });
  __setNotificationDispatchRuntimeForTests({
    schedule: (work) => { scheduled.push(work); },
    sleep: async () => {},
    jitterMs: () => 0,
    desktopAckTimeoutMs: 50,
  });
  registerNotificationSocketServer(fakeIo);
});

afterEach(() => {
  registerNotificationSocketServer(null);
  __resetNotificationDispatchRuntimeForTests();
  __resetNotificationPresenceForTests();
  __resetNotificationBadgesForTests();
  __resetFeishuBotForTests();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

/** One Server, a DM from Alice to Bob; Bob signs in with Feishu (union_id on_bob). */
async function seedDm(db: ReturnType<typeof getDb>) {
  const [alice] = await db.insert(users).values({ email: "alice@corp.test", name: "Alice", passwordHash: "x", emailVerified: true }).returning();
  const [bob] = await db.insert(users).values({ email: "bob@corp.test", name: "Bob", passwordHash: "x", emailVerified: true }).returning();
  const [server] = await db.insert(servers).values({ name: "efflora", slug: "efflora", ownerId: alice!.id }).returning();
  await db.insert(serverMembers).values([
    { serverId: server!.id, userId: alice!.id, role: "owner" },
    { serverId: server!.id, userId: bob!.id, role: "member" },
  ]);
  await db.insert(userAuthIdentities).values({ userId: bob!.id, provider: "feishu", providerUserId: "on_bob" });
  const [dm] = await db.insert(channels).values({ serverId: server!.id, name: "dm-alice-bob", type: "dm" }).returning();
  await db.insert(channelHumans).values([{ channelId: dm!.id, userId: alice!.id }, { channelId: dm!.id, userId: bob!.id }]);
  const [message] = await db.insert(messages).values({ channelId: dm!.id, senderType: "user", senderId: alice!.id, content: "午饭吃什么？", seq: 1 }).returning();
  const row: NotificationEnqueueRow = {
    receiverId: bob!.id,
    serverId: server!.id,
    kind: "dm",
    sourceChannelId: dm!.id,
    messageId: message!.id,
    messageSeq: message!.seq,
    activityAt: new Date(),
    personalMention: true,
    eventKey: `message:${message!.id}`,
    category: "dm",
  };
  return { alice: alice!, bob: bob!, server: server!, dm: dm!, row };
}

/** Enqueue and run the drain it schedules; the outbox row afterwards. */
async function deliver(row: NotificationEnqueueRow) {
  const [id] = await enqueueNotificationRows([row]);
  assert.ok(id);
  while (scheduled.length > 0) for (const work of scheduled.splice(0)) await work();
  const [outbox] = await getDb().select().from(notificationOutbox).where(eq(notificationOutbox.id, id));
  return { id, outbox: outbox!, counts: outbox!.transports as Record<string, unknown> };
}

test("a DM to someone not using Raft sends them a Feishu card by union_id, with the redacted text and a link into Raft", async ({ db }) => {
  const { row } = await seedDm(db);
  const { id, outbox, counts } = await deliver(row);
  assert.equal(outbox.status, "delivered");
  assert.equal(counts.feishuBot, 1);
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal(card!.unionId, "on_bob");
  assert.equal(card!.uuid, `raft-${id}`, "Feishu drops a repeat of the same row");
  assert.equal(card!.title, "Alice");
  assert.equal(card!.body, "午饭吃什么？");
  assert.ok(card!.url.startsWith(`${APP_URL}/s/efflora/`), card!.url);
});

test("someone using Raft in a browser tab gets no card; the dispatcher says why", async ({ db }) => {
  const { bob, row } = await seedDm(db);
  await recordPresenceActivity(bob.id, "web", { active: true, idleSeconds: 0, locked: false, attended: true });
  const { counts } = await deliver(row);
  assert.deepEqual(cards, []);
  assert.equal(counts.feishuBotSkippedByPresence, 1);
  assert.equal(counts.feishuBot, undefined);
});

test("a muted Server sends no card (the policy decides for Feishu as for every transport)", async ({ db }) => {
  const { bob, server, row } = await seedDm(db);
  await db.update(serverMembers).set({ serverPushMode: "none" })
    .where(and(eq(serverMembers.userId, bob.id), eq(serverMembers.serverId, server.id)));
  await deliver({ ...row, personalMention: false, category: "channel", kind: "channel" });
  assert.deepEqual(cards, []);
});

test("Feishu refusing a card never fails the other transports: logged and counted", async ({ db }) => {
  const { row } = await seedDm(db);
  sendAnswer = () => ({ code: 230013, msg: "Bot has NO availability to this user." });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { outbox, counts } = await deliver(row);
    assert.equal(outbox.status, "delivered", "the desktop alert still went");
    assert.equal(counts.desktop, 1);
    assert.equal(counts.feishuBotFailed, 1);
    assert.equal(counts.feishuBot, undefined);
    assert.ok(warn.mock.calls.some((args) => String(args[0]).includes("Feishu card not sent")));
  } finally {
    warn.mockRestore();
  }
});

test("with the bot off (or RAFT_INTERNAL off) nothing calls Feishu and the outbox row is upstream's", async ({ db }) => {
  const { row } = await seedDm(db);
  delete process.env.FEISHU_BOT_NOTIFICATIONS;
  const { counts } = await deliver(row);
  assert.deepEqual(cards, []);
  assert.deepEqual(Object.keys(counts).filter((key) => key.startsWith("feishu")), []);
  process.env.FEISHU_BOT_NOTIFICATIONS = "on";
  delete process.env.RAFT_INTERNAL;
  const second = await deliver({ ...row, eventKey: `${row.eventKey}:again`, activityAt: new Date() });
  assert.deepEqual(cards, []);
  assert.deepEqual(Object.keys(second.counts).filter((key) => key.startsWith("feishu")), []);
});

describe("transports/feishuBot", () => {
  const built = {
    envelope: { url: "/s/efflora/dm/d1?message=m1" },
    routeUrl: "/s/efflora/dm/d1",
    push: { title: "#general", subtitle: "efflora", body: "Alice: hi" },
  } as unknown as BuiltNotification;

  it("titles the card like a Web Push and opens the envelope's target", () => {
    assert.deepEqual(feishuBotCard(built, APP_URL), {
      title: "#general · efflora",
      body: "Alice: hi",
      url: `${APP_URL}/s/efflora/dm/d1?message=m1`,
      buttonLabel: "在 Raft 中查看",
    });
  });

  it("is skipped only while a desktop app or browser tab of theirs had input in the active window", () => {
    const now = 10_000_000;
    assert.equal(feishuBotSkippedForPresence(undefined, now), false, "a failed lookup sends");
    assert.equal(feishuBotSkippedForPresence({}, now), false);
    assert.equal(feishuBotSkippedForPresence({ web: { lastSeenAt: now, lastInputAt: now - 1_000 } }, now), true);
    assert.equal(feishuBotSkippedForPresence({ desktop: { lastSeenAt: now, lastInputAt: now - 1_000 } }, now), true);
    assert.equal(feishuBotSkippedForPresence({ web: { lastSeenAt: now, lastInputAt: now - 60 * 60_000 } }, now), false, "idle tab");
    assert.equal(feishuBotSkippedForPresence({ mobile: { lastSeenAt: now, lastInputAt: now } }, now), false, "a phone is not Raft on a computer");
  });
});
