// This fork: with RAFT_INTERNAL on, the hosted service's own surfaces are not there
// (middleware/hiddenInRaftInternal.ts): app downloads (feeds on hands.build and GitHub), feedback
// to Raft's team, release notes, RaftBench and the assistant's WeChat bridge answer exactly as a
// path no route takes, before auth. Off, they are mounted as upstream has them.
import assert from "node:assert/strict";
import { createApiTest } from "../test/integration/apiTest";
import { tokenForHuman } from "../test/integration/credentials";
import { unknownRouteBody } from "../lib/unknownRoute";
import { createServer, headers, seedUser } from "./channels.api.fixtures";
import { parseAppReviewNotificationRecipients } from "../services/emailService";

const test = createApiTest();

const before = process.env.RAFT_INTERNAL;
afterEach(() => {
  if (before === undefined) delete process.env.RAFT_INTERNAL;
  else process.env.RAFT_INTERNAL = before;
});

async function answer(url: string, init?: RequestInit) {
  const res = await fetch(url, { redirect: "manual", ...init });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // A redirect or a non-JSON answer: not the catch-all.
  }
  return { status: res.status, body };
}

test("RAFT_INTERNAL=on: downloads, feedback, release notes, RaftBench and WeChat answer as unknown routes; off, they are mounted", async ({ app }) => {
  const owner = await seedUser("cloud-surfaces-owner@slock.test", "cloud-surfaces-owner");
  const server = await createServer("Cloud Surfaces", "cloud-surfaces", owner.id);
  const auth = { headers: headers(await tokenForHuman(owner.email), server.id) };
  const paths: Array<[string, RequestInit | undefined]> = [
    ["/api/mobile-download?platform=ios", undefined],
    ["/api/desktop-download/platforms", undefined],
    ["/api/release-notes", undefined],
    ["/api/product-feedback/tickets", auth],
    ["/api/raftbench/readers", auth],
    [`/api/servers/${server.id}/assistant/wechat/status`, auth],
  ];

  delete process.env.RAFT_INTERNAL;
  for (const [path, init] of paths) {
    const off = await answer(`${app.baseUrl}${path}`, init);
    assert.notDeepEqual(off.body, unknownRouteBody(path.split("?")[0]), `${path} is mounted with the switch off (${off.status})`);
  }

  process.env.RAFT_INTERNAL = "on";
  for (const [path, init] of paths) {
    const on = await answer(`${app.baseUrl}${path}`, init);
    assert.equal(on.status, 404, path);
    assert.deepEqual(on.body, unknownRouteBody(path.split("?")[0]), `${path}: answered as a path no route takes`);
  }
  // Before auth: no session gets the same answer, not a 401 that tells the route is there.
  const anonymous = await answer(`${app.baseUrl}/api/product-feedback/tickets`);
  assert.deepEqual([anonymous.status, anonymous.body], [404, unknownRouteBody("/api/product-feedback/tickets")]);
});

test("app review mail: the internal Raft mails no one at Raft unless APP_REVIEW_NOTIFICATION_RECIPIENTS names someone", () => {
  assert.deepEqual(parseAppReviewNotificationRecipients(undefined, true), []);
  assert.deepEqual(parseAppReviewNotificationRecipients("  ", true), []);
  assert.deepEqual(parseAppReviewNotificationRecipients("Admin@efflora.test", true), ["admin@efflora.test"]);
  assert.deepEqual(parseAppReviewNotificationRecipients(undefined, false), ["august@botiverse.dev"], "upstream's default with the switch off");
});
