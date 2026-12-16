// This fork: on the internal Raft (RAFT_INTERNAL=on) a Feishu sign-in makes an account only after
// an admin approved the person or let their email in ahead of time (services/feishuAdmission.ts,
// routes/feishuAdmissions.ts). Off, sign-in is upstream's.
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { createApiTest } from "../test/integration/apiTest";
import { openTestApp } from "../test/integration/app";
import { createSeed } from "../test/integration/seed";
import { accessTokenForTest } from "../test/integration/credentials";
import { applyForkStep } from "../test/forkSteps";
import { getDb } from "../db/index";
import { integrationAuditEvents, serverMembers, serverMembershipDepartures, sessionFamilies, userAuthIdentities, users } from "../db/schema";
import { forkFeishuAdmissions } from "../db/forkSchema";
import { setEditionForTest } from "../test/edition";
import { HUMAN_USER_LIMIT } from "../edition";
import { __resetFeishuBotForTests, drainFeishuBotTasksForTests } from "../services/feishuBot";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const ONE_BY_ONE_GIF = Buffer.from("R0lGODdhAQABAIABAP///wAAACwAAAAAAQABAAACAkQBADs=", "base64");

type FeishuPerson = { union_id: string; open_id: string; name: string; email?: string };

const ENV_KEYS = ["RAFT_INTERNAL", "FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_TENANT_KEY", "FEISHU_AUTO_APPROVE", "AUTO_JOIN_SERVER_SLUG", "PASSWORD_LOGIN", "FEISHU_BOT_NOTIFICATIONS", "APP_URL"] as const;

const BOT_TOKEN_URL = "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal";
const BOT_MESSAGE_URL = "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=union_id";
/** Cards the Feishu bot sent in this test (PR-E): to whom, the card's title and its button's link. */
let botCards: Array<{ unionId: string; title: string; url: string }> = [];

/** Feishu as configured on dell3, with `people` answering by authorization code. */
async function withFeishu<T>(internal: boolean, people: Record<string, FeishuPerson>, run: (app: Awaited<ReturnType<typeof openTestApp>>) => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.FEISHU_APP_ID = "cli_test";
  process.env.FEISHU_APP_SECRET = "secret";
  delete process.env.FEISHU_TENANT_KEY;
  delete process.env.FEISHU_AUTO_APPROVE;
  delete process.env.PASSWORD_LOGIN;
  process.env.AUTO_JOIN_SERVER_SLUG = "efflora";
  if (internal) process.env.RAFT_INTERNAL = "on";
  else delete process.env.RAFT_INTERNAL;
  const originalFetch = globalThis.fetch;
  const tokens = new Map<string, FeishuPerson>();
  botCards = [];
  __resetFeishuBotForTests();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === BOT_TOKEN_URL) return Response.json({ code: 0, tenant_access_token: "t-bot", expire: 7200 });
    if (url === BOT_MESSAGE_URL) {
      const body = JSON.parse(String(init?.body)) as { receive_id: string; content: string };
      const card = JSON.parse(body.content) as { header: { title: { content: string } }; elements: Array<{ tag: string; actions?: Array<{ url: string }> }> };
      botCards.push({
        unionId: body.receive_id,
        title: card.header.title.content,
        url: card.elements.find((element) => element.tag === "action")?.actions?.[0]?.url ?? "",
      });
      return Response.json({ code: 0, data: { message_id: `om_${botCards.length}` } });
    }
    if (url === "https://open.feishu.cn/open-apis/authen/v2/oauth/token") {
      const { code } = JSON.parse(String(init?.body)) as { code: string };
      const person = people[code];
      if (!person) return Response.json({ code: 20003, error: "invalid_grant" });
      tokens.set(`token-${code}`, person);
      return Response.json({ code: 0, access_token: `token-${code}` });
    }
    if (url === "https://open.feishu.cn/open-apis/authen/v1/user_info") {
      const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "";
      const person = tokens.get(token);
      if (!person) return Response.json({ code: 99991663, msg: "invalid token" });
      return Response.json({ code: 0, data: { ...person, avatar_url: "https://example.test/feishu.gif", tenant_key: "t1" } });
    }
    if (url === "https://example.test/feishu.gif") {
      return new Response(ONE_BY_ONE_GIF, { status: 200, headers: { "Content-Type": "image/gif", "Content-Length": String(ONE_BY_ONE_GIF.byteLength) } });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  const app = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
  try {
    await applyForkStep("20-feishu-admissions.sql");
    return await run(app);
  } finally {
    await drainFeishuBotTasksForTests();
    __resetFeishuBotForTests();
    globalThis.fetch = originalFetch;
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await app.close();
  }
}

function cookiePairs(response: Response): string {
  return response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
}

/** The web sign-in with Feishu up to the callback page: its `error`, or the completion `code` and the cookies to finish it with. */
async function feishuCallback(baseUrl: string, code: string): Promise<{ error: string | null; code: string | null; cookie: string }> {
  const start = await fetch(`${baseUrl}/api/auth/feishu/start`, { redirect: "manual" });
  assert.equal(start.status, 302, await start.clone().text());
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const callback = await fetch(`${baseUrl}/api/auth/feishu/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
    redirect: "manual",
    headers: { Cookie: cookiePairs(start) },
  });
  assert.equal(callback.status, 302, await callback.clone().text());
  const landed = new URL(callback.headers.get("location")!);
  return { error: landed.searchParams.get("error"), code: landed.searchParams.get("code"), cookie: cookiePairs(callback) };
}

/** The whole web sign-in, as the callback page finishes it (no terms accepted: the internal Raft asks for none). */
async function feishuSignIn(baseUrl: string, code: string): Promise<{ error: string | null; status?: number; body?: any }> {
  const callback = await feishuCallback(baseUrl, code);
  if (callback.error) return { error: callback.error };
  const complete = await fetch(`${baseUrl}/api/auth/feishu/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: callback.cookie },
    body: JSON.stringify({ code: callback.code }),
  });
  return { error: null, status: complete.status, body: await complete.json() };
}

async function accountOf(unionId: string) {
  const [row] = await getDb().select({ userId: userAuthIdentities.userId }).from(userAuthIdentities)
    .where(and(eq(userAuthIdentities.provider, "feishu"), eq(userAuthIdentities.providerUserId, unionId)));
  return row?.userId ?? null;
}

async function seedEfflora() {
  const seed = createSeed(getDb());
  const owner = await seed.human();
  const member = await seed.human();
  const server = await seed.server({ owner, members: [member], slug: "efflora", name: "efflora" });
  return { owner, member, server, ownerToken: await accessTokenForTest(owner.id), memberToken: await accessTokenForTest(member.id) };
}

function api(baseUrl: string, token: string) {
  return (method: string, path: string, body?: unknown) => fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      // The web's api client sends the Server it is in with every request.
      "X-Server-Id": /^\/api\/servers\/([^/]+)/.exec(path)?.[1] ?? "",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const ALICE: FeishuPerson = { union_id: "on_alice", open_id: "ou_alice", name: "Alice", email: "alice@corp.test" };
const BOB: FeishuPerson = { union_id: "on_bob", open_id: "ou_bob", name: "Bob", email: "Bob@Corp.test" };
const CAROL: FeishuPerson = { union_id: "on_carol", open_id: "ou_carol", name: "Carol", email: "carol@corp.test" };

test("an unapproved Feishu sign-in makes no account and records a request; after an admin approves it, the next sign-in makes the account and joins efflora", async () => {
  await withFeishu(true, { alice: ALICE }, async (app) => {
    const { server, ownerToken } = await seedEfflora();

    const first = await feishuSignIn(app.baseUrl, "alice");
    assert.equal(first.error, "feishu_admission_pending");
    assert.equal(await accountOf("on_alice"), null);
    assert.equal((await getDb().select().from(users).where(eq(users.email, "alice@corp.test"))).length, 0, "no account yet");
    const [request] = await getDb().select().from(forkFeishuAdmissions).where(eq(forkFeishuAdmissions.unionId, "on_alice"));
    assert.equal(request?.status, "pending");
    assert.equal(request?.openId, "ou_alice");
    assert.equal(request?.name, "Alice");
    assert.equal(request?.email, "alice@corp.test");

    // Asking again keeps one request.
    assert.equal((await feishuSignIn(app.baseUrl, "alice")).error, "feishu_admission_pending");
    const owner = api(app.baseUrl, ownerToken);
    const listed = await owner("GET", `/api/servers/${server.id}/feishu-admissions`);
    assert.equal(listed.status, 200, await listed.clone().text());
    const list = await listed.json() as { requests: Array<{ unionId: string; status: string; accountUserId: string | null }>; preallowed: unknown[] };
    assert.deepEqual(list.requests.map((r) => [r.unionId, r.status, r.accountUserId]), [["on_alice", "pending", null]]);

    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_alice/approve`)).status, 200);
    const second = await feishuSignIn(app.baseUrl, "alice");
    assert.equal(second.error, null);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.ok(second.body.accessToken, "signed in");
    const userId = await accountOf("on_alice");
    assert.ok(userId, "the account exists");
    const [seat] = await getDb().select().from(serverMembers).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, userId!)));
    assert.equal(seat?.role, "member", "AUTO_JOIN_SERVER_SLUG put them into efflora");

    const after = await (await owner("GET", `/api/servers/${server.id}/feishu-admissions`)).json() as { requests: Array<{ status: string; accountUserId: string | null }> };
    assert.deepEqual(after.requests.map((r) => [r.status, r.accountUserId]), [["approved", userId]]);
  });
});

test("an email an admin let in ahead of time gets an account at its first sign-in; a rejected person stays out", async () => {
  await withFeishu(true, { bob: BOB, carol: CAROL }, async (app) => {
    const { server, ownerToken } = await seedEfflora();
    const owner = api(app.baseUrl, ownerToken);

    const bad = await owner("POST", `/api/servers/${server.id}/feishu-admissions/preallowed`, { email: "not an email" });
    assert.equal(bad.status, 400);
    const added = await owner("POST", `/api/servers/${server.id}/feishu-admissions/preallowed`, { email: " BOB@corp.test " });
    assert.equal(added.status, 200, await added.clone().text());
    assert.deepEqual(await added.json(), { ok: true, email: "bob@corp.test" });

    const bob = await feishuSignIn(app.baseUrl, "bob");
    assert.equal(bob.error, null);
    assert.equal(bob.status, 200, JSON.stringify(bob.body));
    assert.ok(await accountOf("on_bob"));
    const list = await (await owner("GET", `/api/servers/${server.id}/feishu-admissions`)).json() as {
      requests: Array<{ unionId: string; status: string; preallowedEmail: string | null }>;
      preallowed: Array<{ email: string; usedAt: string | null }>;
    };
    assert.deepEqual(list.requests.map((r) => [r.unionId, r.status, r.preallowedEmail]), [["on_bob", "approved", "bob@corp.test"]]);
    assert.equal(list.preallowed[0]?.email, "bob@corp.test");
    assert.ok(list.preallowed[0]?.usedAt, "marked used");

    assert.equal((await feishuSignIn(app.baseUrl, "carol")).error, "feishu_admission_pending");
    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_carol/reject`)).status, 200);
    assert.equal((await feishuSignIn(app.baseUrl, "carol")).error, "feishu_admission_rejected");
    assert.equal(await accountOf("on_carol"), null);
    // Letting her email in afterwards doesn't undo the rejection: approving her request does.
    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/preallowed`, { email: "carol@corp.test" })).status, 200);
    assert.equal((await feishuSignIn(app.baseUrl, "carol")).error, "feishu_admission_rejected");
    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_carol/approve`)).status, 200);
    assert.equal((await feishuSignIn(app.baseUrl, "carol")).status, 200);
    assert.ok(await accountOf("on_carol"));

    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_nobody/approve`)).status, 404);
    assert.equal((await owner("DELETE", `/api/servers/${server.id}/feishu-admissions/preallowed/${encodeURIComponent("bob@corp.test")}`)).status, 200);
    assert.equal((await owner("DELETE", `/api/servers/${server.id}/feishu-admissions/preallowed/${encodeURIComponent("bob@corp.test")}`)).status, 404);
  });
});

test("only owners and admins answer requests; a member and a Server other than efflora are refused", async () => {
  await withFeishu(true, {}, async (app) => {
    const { server, owner: ownerUser, memberToken } = await seedEfflora();
    const member = api(app.baseUrl, memberToken);
    for (const [method, path, body] of [
      ["GET", "", undefined],
      ["POST", "/on_alice/approve", undefined],
      ["POST", "/on_alice/reject", undefined],
      ["POST", "/preallowed", { email: "x@corp.test" }],
      ["DELETE", "/preallowed/x%40corp.test", undefined],
    ] as const) {
      const response = await member(method, `/api/servers/${server.id}/feishu-admissions${path}`, body);
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.equal((await response.json() as { code: string }).code, "insufficient_role");
    }
    const other = await createSeed(getDb()).server({ owner: ownerUser, slug: "elsewhere" });
    const owner = api(app.baseUrl, await accessTokenForTest(ownerUser.id));
    assert.equal((await owner("GET", `/api/servers/${other.id}/feishu-admissions`)).status, 404);
  });
});

test("a Feishu email that already belongs to an account is not linked by its password: the person is told to ask an admin", async () => {
  await withFeishu(true, { alice: ALICE }, async (app) => {
    const existing = await createSeed(getDb()).human({ email: "alice@corp.test" });
    assert.equal((await feishuSignIn(app.baseUrl, "alice")).error, "feishu_admission_email_taken");
    assert.equal(await accountOf("on_alice"), null);
    const identities = await getDb().select().from(userAuthIdentities).where(eq(userAuthIdentities.userId, existing.id));
    assert.equal(identities.length, 0);
  });
});

test("approving or letting an email in is refused when the deployment is at its user limit, in words that name no license", async () => {
  await withFeishu(true, { alice: ALICE }, async (app) => {
    setEditionForTest("source-available");
    const seed = createSeed(getDb());
    const { server, ownerToken } = await seedEfflora();
    // owner + member + the rest: HUMAN_USER_LIMIT people, the limit (edition.ts; 100 in this fork).
    for (let i = 0; i < HUMAN_USER_LIMIT - 2; i += 1) await seed.server({ owner: await seed.human() });
    assert.equal((await feishuSignIn(app.baseUrl, "alice")).error, "feishu_admission_pending");
    const owner = api(app.baseUrl, ownerToken);
    const approve = await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_alice/approve`);
    assert.equal(approve.status, 403);
    const refusal = await approve.json() as { code: string; error: string };
    assert.equal(refusal.code, "deployment_user_limit_reached");
    // PR-E: the internal Raft's refusal names no license and no vendor address.
    assert.equal(refusal.error, `This deployment has reached its limit of ${HUMAN_USER_LIMIT} people. Contact your workspace administrator.`);
    const preallow = await owner("POST", `/api/servers/${server.id}/feishu-admissions/preallowed`, { email: "z@corp.test" });
    assert.equal(preallow.status, 403);
    const rejoin = await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_alice/rejoin`);
    assert.equal(rejoin.status, 403, "Re-add is refused the same way");
  });
});

test("the internal Raft refuses password sign-up and has no app-login handoff", async () => {
  await withFeishu(true, {}, async (app) => {
    process.env.PASSWORD_LOGIN = "on";
    const register = await fetch(`${app.baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "new@corp.test", password: "password123", name: "new" }),
    });
    assert.equal(register.status, 403);
    assert.equal((await register.json() as { code: string }).code, "registration_disabled");
    const appLogin = await fetch(`${app.baseUrl}/api/auth/app-login/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(appLogin.status, 404);
  });
});

test("with RAFT_INTERNAL off, a new Feishu sign-in is upstream's: no request, the terms first, then an account", async () => {
  await withFeishu(false, { alice: ALICE }, async (app) => {
    const { server, ownerToken } = await seedEfflora();
    assert.equal((await api(app.baseUrl, ownerToken)("GET", `/api/servers/${server.id}/feishu-admissions`)).status, 404);

    const callback = await feishuCallback(app.baseUrl, "alice");
    assert.equal(callback.error, null);
    assert.equal((await getDb().select().from(forkFeishuAdmissions)).length, 0, "no request recorded");
    const withoutTerms = await fetch(`${app.baseUrl}/api/auth/feishu/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: callback.cookie },
      body: JSON.stringify({ code: callback.code }),
    });
    assert.equal(withoutTerms.status, 422);
    assert.equal((await withoutTerms.json() as { error: string }).error, "LEGAL_ACCEPTANCE_REQUIRED");
  });
});

// ── PR-E: Feishu bot cards, the audit log, Re-add and sign-out on removal ──

/** The owner of efflora signs in with Feishu too (their union_id is on_owner), so the bot can reach them. */
async function linkFeishu(userId: string, unionId: string) {
  await getDb().insert(userAuthIdentities).values({ userId, provider: "feishu", providerUserId: unionId, providerEmail: null });
}

async function auditRows(serverId: string) {
  return getDb().select({ eventType: integrationAuditEvents.eventType, actorId: integrationAuditEvents.actorId, targetType: integrationAuditEvents.targetType, targetId: integrationAuditEvents.targetId, metadata: integrationAuditEvents.metadata })
    .from(integrationAuditEvents)
    .where(eq(integrationAuditEvents.serverId, serverId));
}

test("with FEISHU_BOT_NOTIFICATIONS on, a new request sends the owners and admins a card (not again at every retry), an answer sends the person one, and every answer is in the audit log", async () => {
  await withFeishu(true, { bob: BOB, carol: CAROL }, async (app) => {
    process.env.FEISHU_BOT_NOTIFICATIONS = "on";
    process.env.APP_URL = "https://raft.corp.test";
    const { server, owner: ownerUser, ownerToken } = await seedEfflora();
    await linkFeishu(ownerUser.id, "on_owner");
    const owner = api(app.baseUrl, ownerToken);

    assert.equal((await feishuSignIn(app.baseUrl, "bob")).error, "feishu_admission_pending");
    await drainFeishuBotTasksForTests();
    assert.deepEqual(botCards, [{ unionId: "on_owner", title: "新的加入申请：Bob", url: "https://raft.corp.test/s/efflora/settings/administration" }]);
    // Signing in again while waiting is not another card.
    assert.equal((await feishuSignIn(app.baseUrl, "bob")).error, "feishu_admission_pending");
    await drainFeishuBotTasksForTests();
    assert.equal(botCards.length, 1);

    assert.equal((await feishuSignIn(app.baseUrl, "carol")).error, "feishu_admission_pending");
    await drainFeishuBotTasksForTests();
    botCards = [];
    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_bob/approve`)).status, 200);
    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_carol/reject`)).status, 200);
    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/preallowed`, { email: "dave@corp.test" })).status, 200);
    assert.equal((await owner("DELETE", `/api/servers/${server.id}/feishu-admissions/preallowed/${encodeURIComponent("dave@corp.test")}`)).status, 200);
    await drainFeishuBotTasksForTests();
    assert.deepEqual(botCards.map((card) => [card.unionId, card.title, card.url]).sort(), [
      ["on_bob", "你加入 Raft 的申请已通过", "https://raft.corp.test/"],
      ["on_carol", "你加入 Raft 的申请没有通过", "https://raft.corp.test/"],
    ]);

    const rows = await auditRows(server.id);
    assert.deepEqual(rows.map((row) => row.eventType).sort(), [
      "feishu_admission.approved",
      "feishu_admission.preallowed_added",
      "feishu_admission.preallowed_removed",
      "feishu_admission.rejected",
    ]);
    assert.ok(rows.every((row) => row.actorId === ownerUser.id));
    const approved = rows.find((row) => row.eventType === "feishu_admission.approved")!;
    assert.deepEqual(approved.metadata, { unionId: "on_bob", name: "Bob", email: "bob@corp.test" });
    assert.deepEqual(rows.find((row) => row.eventType === "feishu_admission.preallowed_added")!.metadata, { email: "dave@corp.test" });

    // The Server's audit log (the page Settings → Administration reads) has them, newest first.
    const listed = await owner("GET", `/api/servers/${server.id}/audit-events?category=membership`);
    assert.equal(listed.status, 200, await listed.clone().text());
    const page = await listed.json() as { events: Array<{ eventType: string }>; people: Record<string, { name: string }> };
    assert.deepEqual(page.events.map((event) => event.eventType), [
      "feishu_admission.preallowed_removed",
      "feishu_admission.preallowed_added",
      "feishu_admission.rejected",
      "feishu_admission.approved",
    ]);
    assert.ok(page.people[`human:${ownerUser.id}`], "the actor is named");
  });
});

test("without FEISHU_BOT_NOTIFICATIONS nothing calls the Feishu bot, and the answers are still audited", async () => {
  await withFeishu(true, { bob: BOB }, async (app) => {
    process.env.APP_URL = "https://raft.corp.test";
    const { server, owner: ownerUser, ownerToken } = await seedEfflora();
    await linkFeishu(ownerUser.id, "on_owner");
    assert.equal((await feishuSignIn(app.baseUrl, "bob")).error, "feishu_admission_pending");
    assert.equal((await api(app.baseUrl, ownerToken)("POST", `/api/servers/${server.id}/feishu-admissions/on_bob/approve`)).status, 200);
    await drainFeishuBotTasksForTests();
    assert.deepEqual(botCards, []);
    assert.deepEqual((await auditRows(server.id)).map((row) => row.eventType), ["feishu_admission.approved"]);
  });
});

test("removing someone from the internal Server signs them out everywhere; Re-add brings them back as a member, audited", async () => {
  await withFeishu(true, { alice: ALICE }, async (app) => {
    const seed = createSeed(getDb());
    const { server, owner: ownerUser, ownerToken } = await seedEfflora();
    const owner = api(app.baseUrl, ownerToken);
    assert.equal((await feishuSignIn(app.baseUrl, "alice")).error, "feishu_admission_pending");
    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_alice/approve`)).status, 200);
    const signedIn = await feishuSignIn(app.baseUrl, "alice");
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    const aliceId = (await accountOf("on_alice"))!;
    const aliceToken = signedIn.body.accessToken as string;
    const me = (token: string) => fetch(`${app.baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal((await me(aliceToken)).status, 200);

    // Removed from another Server: nothing more than upstream's removal.
    const elsewhere = await seed.server({ owner: ownerUser, members: [{ id: aliceId } as never], slug: "elsewhere" });
    assert.equal((await owner("DELETE", `/api/servers/${elsewhere.id}/members/${aliceId}`)).status, 200);
    assert.equal((await me(aliceToken)).status, 200, "still signed in");

    // Removed from the company's Server: every session revoked at once.
    assert.equal((await owner("DELETE", `/api/servers/${server.id}/members/${aliceId}`)).status, 200);
    assert.equal((await me(aliceToken)).status, 401, "signed out");
    const live = await getDb().select().from(sessionFamilies).where(eq(sessionFamilies.userId, aliceId));
    assert.ok(live.length > 0 && live.every((family) => family.revokedAt !== null), "every session family revoked");

    // Signing in again does not bring her back (upstream's auto-join refuses a removed person).
    assert.equal((await feishuSignIn(app.baseUrl, "alice")).status, 200);
    assert.equal((await getDb().select().from(serverMembers).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, aliceId)))).length, 0);

    // The list says so, and offers Re-add.
    const before = await (await owner("GET", `/api/servers/${server.id}/feishu-admissions`)).json() as { requests: Array<{ unionId: string; inServer?: boolean; removedFromServer?: boolean }>; removedMembers: unknown[] };
    assert.deepEqual(before.requests.map((r) => [r.unionId, r.inServer, r.removedFromServer]), [["on_alice", false, true]]);
    assert.deepEqual(before.removedMembers, [], "she has a request row, so she is not listed twice");

    const rejoin = await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_alice/rejoin`);
    assert.equal(rejoin.status, 200, await rejoin.clone().text());
    assert.deepEqual(await rejoin.json(), { ok: true, userId: aliceId, alreadyMember: false });
    const [seat] = await getDb().select().from(serverMembers).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, aliceId)));
    assert.equal(seat?.role, "member");
    assert.equal((await getDb().select().from(serverMembershipDepartures).where(and(eq(serverMembershipDepartures.serverId, server.id), eq(serverMembershipDepartures.userId, aliceId)))).length, 0, "the removal no longer blocks auto-join");
    const after = await (await owner("GET", `/api/servers/${server.id}/feishu-admissions`)).json() as { requests: Array<{ inServer?: boolean; removedFromServer?: boolean }> };
    assert.deepEqual(after.requests.map((r) => [r.inServer, r.removedFromServer]), [[true, false]]);
    const again = await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_alice/rejoin`);
    assert.deepEqual(await again.json(), { ok: true, userId: aliceId, alreadyMember: true });
    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_nobody/rejoin`)).status, 404);

    const rejoined = (await auditRows(server.id)).filter((row) => row.eventType === "feishu_admission.rejoined");
    assert.equal(rejoined.length, 1, "one audit row: the second Re-add changed nothing");
    assert.equal(rejoined[0]!.targetType, "human");
    assert.equal(rejoined[0]!.targetId, aliceId);
    assert.deepEqual(rejoined[0]!.metadata, { unionId: "on_alice", name: "Alice" });
  });
});

test("a Feishu account from before requests, removed from the Server, is listed under removedMembers and can be added back", async () => {
  await withFeishu(true, {}, async (app) => {
    const seed = createSeed(getDb());
    const { server, ownerToken } = await seedEfflora();
    const legacy = await seed.human({ email: "erin@corp.test" });
    await linkFeishu(legacy.id, "on_erin");
    const owner = api(app.baseUrl, ownerToken);
    await getDb().insert(serverMembers).values({ serverId: server.id, userId: legacy.id, role: "member" });
    assert.equal((await owner("DELETE", `/api/servers/${server.id}/members/${legacy.id}`)).status, 200);
    const listed = await (await owner("GET", `/api/servers/${server.id}/feishu-admissions`)).json() as { removedMembers: Array<{ unionId: string; userId: string; email: string | null }> };
    assert.deepEqual(listed.removedMembers.map((m) => [m.unionId, m.userId, m.email]), [["on_erin", legacy.id, "erin@corp.test"]]);
    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_erin/rejoin`)).status, 200);
    const relisted = await (await owner("GET", `/api/servers/${server.id}/feishu-admissions`)).json() as { removedMembers: unknown[] };
    assert.deepEqual(relisted.removedMembers, []);
  });
});

test("Re-add is for owners and admins only, and not mounted with RAFT_INTERNAL off", async () => {
  await withFeishu(true, {}, async (app) => {
    const { server, memberToken } = await seedEfflora();
    const refused = await api(app.baseUrl, memberToken)("POST", `/api/servers/${server.id}/feishu-admissions/on_alice/rejoin`);
    assert.equal(refused.status, 403);
  });
  await withFeishu(false, {}, async (app) => {
    const { server, ownerToken } = await seedEfflora();
    assert.equal((await api(app.baseUrl, ownerToken)("POST", `/api/servers/${server.id}/feishu-admissions/on_alice/rejoin`)).status, 404);
  });
});

test("FEISHU_AUTO_APPROVE=on admits any member of FEISHU_TENANT_KEY on first sign-in, refuses when tenant key is unset, and still honors explicit rejection", async () => {
  await withFeishu(true, { alice: ALICE, bob: BOB, carol: CAROL }, async (app) => {
    const { server, ownerToken } = await seedEfflora();
    const owner = api(app.baseUrl, ownerToken);

    // Without FEISHU_TENANT_KEY, FEISHU_AUTO_APPROVE=on refuses to auto-approve (safety guard).
    process.env.FEISHU_AUTO_APPROVE = "on";
    assert.equal((await feishuSignIn(app.baseUrl, "carol")).error, "feishu_admission_pending");
    assert.equal((await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_carol/reject`)).status, 200);

    // Once FEISHU_TENANT_KEY is set, a brand-new tenant member (alice) signs in and joins efflora immediately.
    process.env.FEISHU_TENANT_KEY = "t1";
    const first = await feishuSignIn(app.baseUrl, "alice");
    assert.equal(first.error, null);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const aliceId = await accountOf("on_alice");
    assert.ok(aliceId, "account created on first sign-in");
    const [seat] = await getDb().select().from(serverMembers).where(and(eq(serverMembers.serverId, server.id), eq(serverMembers.userId, aliceId!)));
    assert.equal(seat?.role, "member", "auto-joined efflora on first sign-in");
    const [row] = await getDb().select().from(forkFeishuAdmissions).where(eq(forkFeishuAdmissions.unionId, "on_alice"));
    assert.equal(row?.status, "approved");

    // An explicitly rejected person (carol) still cannot bypass rejection via auto-approve.
    assert.equal((await feishuSignIn(app.baseUrl, "carol")).error, "feishu_admission_rejected");
    assert.equal(await accountOf("on_carol"), null);
  });
});
