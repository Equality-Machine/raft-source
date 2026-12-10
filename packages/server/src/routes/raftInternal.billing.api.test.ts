// This fork (PR-A): under RAFT_INTERNAL (config/raftInternal.ts) there are no plans or billing.
// Every Server is on the internal founder plan (selfhost/scripts/fork-steps/10-servers-founder-plan.sql),
// and the routes that sell, seat or redeem answer as if they were not mounted
// (middleware/hiddenInRaftInternal.ts). The plan summary and the price list stay: the web reads them
// well beyond billing. With the switch off, each answers as upstream's does.
import { fixturePasswordHash, tokenForHuman } from "../test/integration/credentials";
import { createApiTest } from "../test/integration/apiTest";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";

import { getDb } from "../db/index";
import { servers, users } from "../db/schema";
import { createServer as createServerRecord } from "../services/serverService";
import { setRaftInternalForTest } from "../config/raftInternal";

const test = createApiTest({ humanActivityMuteFlagDefaultEnabled: true });

afterEach(() => {
  setRaftInternalForTest(null);
});

async function seedOwnerWithServer(name: string) {
  const [user] = await getDb().insert(users).values({
    email: `${name}@slock.test`,
    name,
    displayName: name,
    passwordHash: await fixturePasswordHash("password123"),
    emailVerified: true,
    profileSetupCompletedAt: new Date(),
  }).returning();
  const server = await createServerRecord(name, name, user.id);
  return { server, token: await tokenForHuman(`${name}@slock.test`) };
}

function call(baseUrl: string, token: string, method: string, path: string, serverId: string, body?: unknown) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "X-Server-Id": serverId },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const HIDDEN: Array<[string, string]> = [
  ["POST", "/api/billing/checkout"],
  ["POST", "/api/billing/portal"],
  ["POST", "/api/billing/cancel"],
  ["POST", "/api/billing/seat-pack-quantity"],
  ["GET", "/api/billing/prepaid/offer"],
  ["GET", "/api/billing/payment-method"],
  ["GET", "/api/billing/hosted-runtime-usage"],
  ["POST", "/api/webhooks/stripe"],
  ["POST", "/api/appsumo/webhook"],
  ["GET", "/api/appsumo/oauth/callback"],
  ["GET", "/api/appsumo/redemption"],
  ["POST", "/api/appsumo/redemption/bind"],
  ["POST", "/api/actions/seat-requests"],
  ["GET", `/api/actions/${randomUUID()}/seat-request`],
  ["POST", "/api/invites/seat-blocked"],
];

test("billing, AppSumo and seat routes answer as if not mounted; off, they answer", async ({ app }) => {
  const { server, token } = await seedOwnerWithServer("billing-hidden");
  setRaftInternalForTest(true);
  for (const [method, path] of HIDDEN) {
    const res = await call(app.baseUrl, token, method, path, server.id, method === "POST" ? {} : undefined);
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.equal(((await res.json()) as { path?: unknown }).path, path.replace(/\?.*$/u, ""), `${method} ${path}: the catch-all's answer`);
  }
  const upgradeStep = await call(app.baseUrl, token, "POST", `/api/servers/${server.id}/setup-upgrade-prompt`, server.id, {});
  assert.equal(upgradeStep.status, 404);

  setRaftInternalForTest(false);
  for (const [method, path] of HIDDEN) {
    const res = await call(app.baseUrl, token, method, path, server.id, method === "POST" ? {} : undefined);
    const body = await res.text();
    assert.ok(res.status !== 404 || !body.includes(`"path":"${path}"`), `${method} ${path} off: ${res.status} ${body}`);
  }
});

test("the plan summary, the price list and the seat-join blocks stay readable", async ({ app }) => {
  const { server, token } = await seedOwnerWithServer("billing-reads");
  setRaftInternalForTest(true);
  const subscription = await call(app.baseUrl, token, "GET", "/api/billing/subscription", server.id);
  assert.equal(subscription.status, 200, await subscription.clone().text());
  const pricing = await call(app.baseUrl, token, "GET", "/api/billing/pricing", server.id);
  assert.equal(pricing.status, 200, await pricing.clone().text());
  const blocks = await call(app.baseUrl, token, "GET", `/api/servers/${server.id}/seat-join-blocks`, server.id);
  assert.equal(blocks.status, 200);
  assert.deepEqual(await blocks.json(), { blocks: [] });
});

test("the fork step puts every Server on the founder plan, and running it again changes nothing", async ({ db }) => {
  const { server: free } = await seedOwnerWithServer("plan-free");
  const { server: downgraded } = await seedOwnerWithServer("plan-downgraded");
  await db.update(servers).set({ plan: "free" }).where(eq(servers.id, free.id));
  await db.update(servers).set({ plan: "pro", planDowngradedAt: new Date() }).where(eq(servers.id, downgraded.id));

  const step = readFileSync(fileURLToPath(new URL("../../../../selfhost/scripts/fork-steps/10-servers-founder-plan.sql", import.meta.url)), "utf8");
  for (let run = 0; run < 2; run++) {
    await db.execute(sql.raw(step));
    for (const id of [free.id, downgraded.id]) {
      const [row] = await db.select({ plan: servers.plan, planDowngradedAt: servers.planDowngradedAt }).from(servers).where(eq(servers.id, id));
      assert.deepEqual(row, { plan: "founder", planDowngradedAt: null }, `run ${run + 1}`);
    }
  }
});
