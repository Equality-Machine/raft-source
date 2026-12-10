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
import { serverMembers, userAuthIdentities, users } from "../db/schema";
import { forkFeishuAdmissions } from "../db/forkSchema";
import { setEditionForTest } from "../test/edition";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const ONE_BY_ONE_GIF = Buffer.from("R0lGODdhAQABAIABAP///wAAACwAAAAAAQABAAACAkQBADs=", "base64");

type FeishuPerson = { union_id: string; open_id: string; name: string; email?: string };

const ENV_KEYS = ["RAFT_INTERNAL", "FEISHU_APP_ID", "FEISHU_APP_SECRET", "FEISHU_TENANT_KEY", "AUTO_JOIN_SERVER_SLUG", "PASSWORD_LOGIN"] as const;

/** Feishu as configured on dell3, with `people` answering by authorization code. */
async function withFeishu<T>(internal: boolean, people: Record<string, FeishuPerson>, run: (app: Awaited<ReturnType<typeof openTestApp>>) => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.FEISHU_APP_ID = "cli_test";
  process.env.FEISHU_APP_SECRET = "secret";
  delete process.env.FEISHU_TENANT_KEY;
  delete process.env.PASSWORD_LOGIN;
  process.env.AUTO_JOIN_SERVER_SLUG = "efflora";
  if (internal) process.env.RAFT_INTERNAL = "on";
  else delete process.env.RAFT_INTERNAL;
  const originalFetch = globalThis.fetch;
  const tokens = new Map<string, FeishuPerson>();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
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

test("approving or letting an email in is refused when the deployment is at the Raft License user limit", async () => {
  await withFeishu(true, { alice: ALICE }, async (app) => {
    setEditionForTest("source-available");
    const seed = createSeed(getDb());
    const { server, ownerToken } = await seedEfflora();
    // owner + member + 3 more: 5 people, the limit.
    for (let i = 0; i < 3; i += 1) await seed.server({ owner: await seed.human() });
    assert.equal((await feishuSignIn(app.baseUrl, "alice")).error, "feishu_admission_pending");
    const owner = api(app.baseUrl, ownerToken);
    const approve = await owner("POST", `/api/servers/${server.id}/feishu-admissions/on_alice/approve`);
    assert.equal(approve.status, 403);
    assert.equal((await approve.json() as { code: string }).code, "deployment_user_limit_reached");
    const preallow = await owner("POST", `/api/servers/${server.id}/feishu-admissions/preallowed`, { email: "z@corp.test" });
    assert.equal(preallow.status, 403);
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
