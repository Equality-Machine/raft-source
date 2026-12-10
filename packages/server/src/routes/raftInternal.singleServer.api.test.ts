// This fork: under RAFT_INTERNAL (config/raftInternal.ts) the deployment has exactly one Server,
// AUTO_JOIN_SERVER_SLUG's. No Server is created, the community join answers 404, that Server is
// neither deleted nor left, no channel is shared outside it and no agent prepares an invite to
// people outside. With the switch off, each of these answers as upstream's does.
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import { openTestApp } from "../test/integration/app";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { EXTERNAL_INVITE_CARD_FEATURE_FLAG_KEY } from "@botiverse/raft-shared";

import { getDb } from "../db/index";
import { featureFlags, servers, users } from "../db/schema";
import { createServer as createServerRecord } from "../services/serverService";
import { setRaftInternalForTest } from "../config/raftInternal";
import { isExternalInviteCardEnabled } from "../services/externalInviteCard";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

const savedSlug = process.env.AUTO_JOIN_SERVER_SLUG;

beforeEach(() => {
  process.env.AUTO_JOIN_SERVER_SLUG = "efflora";
});

afterEach(() => {
  setRaftInternalForTest(null);
  if (savedSlug === undefined) delete process.env.AUTO_JOIN_SERVER_SLUG;
  else process.env.AUTO_JOIN_SERVER_SLUG = savedSlug;
});

async function seedVerifiedUser(name: string) {
  const [user] = await getDb().insert(users).values({
    email: `${name}@slock.test`,
    name,
    displayName: name,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  return { user, token: await tokenForHuman(`${name}@slock.test`) };
}

function call(baseUrl: string, token: string, method: string, path: string, init: { serverId?: string; body?: unknown } = {}) {
  return fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...(init.serverId ? { "X-Server-Id": init.serverId } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

async function codeOf(res: Response): Promise<unknown> {
  return ((await res.json()) as { code?: unknown }).code;
}

test("creating a Server is refused, and nothing is created; off, it is created", async ({ app }) => {
  const { token } = await seedVerifiedUser("ss-create");
  setRaftInternalForTest(true);
  const refused = await call(app.baseUrl, token, "POST", "/servers", { body: { name: "Side", slug: "side-project" } });
  assert.equal(refused.status, 403);
  assert.equal(await codeOf(refused), "server_create_off");
  assert.equal((await getDb().select().from(servers).where(eq(servers.slug, "side-project"))).length, 0);

  setRaftInternalForTest(false);
  const created = await call(app.baseUrl, token, "POST", "/servers", { body: { name: "Side", slug: "side-project" } });
  assert.equal(created.status, 200, await created.clone().text());
});

test("the community join is a 404 for any slug, even with a community server there; off, it joins", async ({ app }) => {
  const { user: owner } = await seedVerifiedUser("ss-community-owner");
  await createServerRecord("The Community", "community", owner.id);
  const { token } = await seedVerifiedUser("ss-community-joiner");
  setRaftInternalForTest(true);
  for (const body of [undefined, { slug: "community" }, { slug: "community-cn" }, { slug: "nope" }]) {
    const res = await call(app.baseUrl, token, "POST", "/servers/join-community", { body });
    assert.equal(res.status, 404, JSON.stringify(body));
    assert.equal(await codeOf(res), "community_server_unavailable");
  }

  setRaftInternalForTest(false);
  const joined = await call(app.baseUrl, token, "POST", "/servers/join-community");
  assert.equal(joined.status, 200, await joined.clone().text());
});

test("the auto-join Server can be neither deleted nor left; another Server can; off, it can be deleted", async ({ app }) => {
  const { user: owner, token: ownerToken } = await seedVerifiedUser("ss-owner");
  const { user: member, token: memberToken } = await seedVerifiedUser("ss-member");
  const efflora = await createServerRecord("efflora", "efflora", owner.id);
  const { addMember } = await import("../services/serverService");
  await addMember(efflora.id, member.id, "member");
  const other = await createServerRecord("Other", "other-one", owner.id);

  setRaftInternalForTest(true);
  const deleted = await call(app.baseUrl, ownerToken, "DELETE", `/servers/${efflora.id}`, { serverId: efflora.id });
  assert.equal(deleted.status, 403);
  assert.equal(await codeOf(deleted), "internal_server_permanent");
  const left = await call(app.baseUrl, memberToken, "POST", `/servers/${efflora.id}/leave`, { serverId: efflora.id });
  assert.equal(left.status, 403);
  assert.equal(await codeOf(left), "internal_server_permanent");
  const [still] = await getDb().select().from(servers).where(eq(servers.id, efflora.id));
  assert.equal(still?.deletedAt ?? null, null, "not deleted");

  const otherDeleted = await call(app.baseUrl, ownerToken, "DELETE", `/servers/${other.id}`, { serverId: other.id });
  assert.equal(otherDeleted.status, 200, await otherDeleted.clone().text());

  // Without AUTO_JOIN_SERVER_SLUG no Server is the permanent one.
  delete process.env.AUTO_JOIN_SERVER_SLUG;
  const leftWithoutSlug = await call(app.baseUrl, memberToken, "POST", `/servers/${efflora.id}/leave`, { serverId: efflora.id });
  assert.equal(leftWithoutSlug.status, 200, await leftWithoutSlug.clone().text());

  process.env.AUTO_JOIN_SERVER_SLUG = "efflora";
  setRaftInternalForTest(false);
  const deletedOff = await call(app.baseUrl, ownerToken, "DELETE", `/servers/${efflora.id}`, { serverId: efflora.id });
  assert.equal(deletedOff.status, 200, await deletedOff.clone().text());
});

test("sharing a channel outside the Server is refused before any handler; off, the handlers answer", async ({ app }) => {
  const { user: owner, token } = await seedVerifiedUser("ss-channels");
  const server = await createServerRecord("efflora", "efflora", owner.id);
  const channelId = randomUUID();
  const inviteId = randomUUID();
  const routes: Array<[string, string]> = [
    ["GET", "/channels/external-connect-servers"],
    ["GET", `/channels/${channelId}/connect-my-servers`],
    ["POST", "/channels/joint-invites/accept-many"],
    ["POST", `/channels/joint-invites/${inviteId}/accept`],
    ["POST", `/channels/${channelId}/connect-my-servers`],
    ["POST", `/channels/${channelId}/connect-new-server`],
    ["POST", "/channels/external-invites/preview"],
    ["POST", `/channels/${channelId}/external-invites/preview`],
    ["POST", `/channels/${channelId}/external-invites`],
    ["POST", `/channels/${channelId}/external-invites/${inviteId}/resend`],
    ["POST", `/channels/${channelId}/external-connect-servers`],
  ];
  setRaftInternalForTest(true);
  for (const [method, path] of routes) {
    const res = await call(app.baseUrl, token, method, path, { serverId: server.id, body: method === "POST" ? {} : undefined });
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.equal(await codeOf(res), "single_server_only", `${method} ${path}`);
  }
  // Reading what exists stays open.
  const listed = await call(app.baseUrl, token, "GET", `/channels/${channelId}/external-invites`, { serverId: server.id });
  assert.notEqual(await codeOf(listed), "single_server_only");

  setRaftInternalForTest(false);
  for (const [method, path] of routes) {
    const res = await call(app.baseUrl, token, method, path, { serverId: server.id, body: method === "POST" ? {} : undefined });
    assert.notEqual(await codeOf(res), "single_server_only", `${method} ${path}`);
  }
});

test("no agent prepares an invite to people outside, even with its flag on", async ({ db }) => {
  const { user: owner } = await seedVerifiedUser("ss-card");
  const server = await createServerRecord("efflora", "efflora", owner.id);
  await db.insert(featureFlags).values({ key: EXTERNAL_INVITE_CARD_FEATURE_FLAG_KEY, enabled: true, defaultEnabled: true, randomizationUnit: "server", salt: "invite-card" })
    .onConflictDoUpdate({ target: featureFlags.key, set: { defaultEnabled: true } });
  assert.equal(await isExternalInviteCardEnabled(server.id), true, "off: the flag decides");
  setRaftInternalForTest(true);
  assert.equal(await isExternalInviteCardEnabled(server.id), false);
});

// Mounted or not is decided when the app is built, so these open their own app.
test("the external-invite and connect-request routes are not mounted; off, they are", async () => {
  const before = process.env.RAFT_INTERNAL;
  const statuses = async () => {
    const { baseUrl, close } = await openTestApp("pglite://", 0, { humanActivityMuteFlagDefaultEnabled: true });
    try {
      const invite = await fetch(`${baseUrl}/api/external-invites/${"x".repeat(43)}`);
      const request = await fetch(`${baseUrl}/api/server-connect-requests/${randomUUID()}`);
      return { invite: invite.status, request: request.status, inviteBody: await invite.text(), requestBody: await request.text() };
    } finally {
      await close();
    }
  };
  try {
    process.env.RAFT_INTERNAL = "on";
    const internal = await statuses();
    delete process.env.RAFT_INTERNAL;
    const upstream = await statuses();
    assert.equal(internal.invite, 404, internal.inviteBody);
    assert.equal(internal.request, 404, internal.requestBody);
    assert.notDeepEqual([internal.inviteBody, internal.requestBody], [upstream.inviteBody, upstream.requestBody], "off: the routers answer");
  } finally {
    if (before === undefined) delete process.env.RAFT_INTERNAL;
    else process.env.RAFT_INTERNAL = before;
  }
});
