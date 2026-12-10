// This fork: Settings → Administration's read-only "Audit log" on the internal Raft
// (administration/AuditLogSection.tsx). It reads upstream's GET /api/servers/:id/audit-events a
// page at a time, filtered by category; only owners and admins see it. The API is stubbed at the
// axios client.
import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import api from "../../../api/client";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { AuditLogSection } from "../administration/AuditLogSection";
import { AUDIT_LOG_PAGE_SIZE, auditEventTargetSummary } from "../administration/auditLogEvents";
import type { ServerAuditEvent, ServerAuditPerson } from "../administration/auditLogEvents";
import { useServerStore } from "../../../store/serverStore";

const originalGet = api.get;
const SERVER_ID = "server-1";

afterEach(() => {
  cleanup();
  api.get = originalGet;
  useServerStore.setState(useServerStore.getInitialState(), true);
});

const OWNER: ServerAuditPerson = { type: "human", id: "u-owner", name: "owner", displayName: "Olivia" };
const BOB: ServerAuditPerson = { type: "human", id: "u-bob", name: "bob", displayName: null };

function event(id: string, eventType: string, overrides: Partial<ServerAuditEvent> = {}): ServerAuditEvent {
  return {
    id,
    eventType,
    eventCategory: "membership",
    outcome: "success",
    actorType: "human",
    actorId: OWNER.id,
    subjectType: null,
    subjectId: null,
    targetType: "human",
    targetId: BOB.id,
    metadata: null,
    createdAt: "2026-12-10T08:30:00.000Z",
    ...overrides,
  };
}

type Page = { events: ServerAuditEvent[]; nextCursor: string | null; people: Record<string, ServerAuditPerson> };

/** Answers each GET with `answer(params)`; returns the params of every request, in order. */
function stubAuditEvents(answer: (params: Record<string, unknown>) => Page | Promise<Page>) {
  const requests: Array<Record<string, unknown>> = [];
  api.get = (async (url: string, config?: { params?: Record<string, unknown> }) => {
    assert.equal(url, `/servers/${SERVER_ID}/audit-events`);
    const params = config?.params ?? {};
    requests.push(params);
    return { data: await answer(params) };
  }) as typeof api.get;
  return requests;
}

function asRole(role: "owner" | "admin" | "member") {
  useServerStore.setState({ current: { id: SERVER_ID, slug: "efflora", name: "efflora", role } } as never);
}

const people = { [`human:${OWNER.id}`]: OWNER, [`human:${BOB.id}`]: BOB };

test("an owner reads who did what, newest first, the Feishu answers in words, and pages on with Load more", async () => {
  asRole("owner");
  const requests = stubAuditEvents((params) => params.cursor === "c-2"
    ? { events: [event("e3", "membership.removed")], nextCursor: null, people }
    : {
      events: [
        event("e1", "feishu_admission.approved", { targetType: "feishu_admission", targetId: null, metadata: { unionId: "on_carol", name: "Carol", email: "carol@corp.test" } }),
        event("e2", "feishu_admission.rejoined", { metadata: { unionId: "on_bob", name: "Bob" } }),
        event("e4", "something.new_upstream", { outcome: "failure", actorType: "system", actorId: null }),
      ],
      nextCursor: "c-2",
      people,
    });
  render(<TestIntlProvider><AuditLogSection /></TestIntlProvider>);
  await waitFor(() => assert.equal(screen.getAllByTestId("audit-log-event").length, 3));
  assert.deepEqual(requests, [{ limit: AUDIT_LOG_PAGE_SIZE }]);
  assert.ok(screen.getByText("Audit log"));

  const [approved, rejoined, unknown] = screen.getAllByTestId("audit-log-event");
  assert.ok(within(approved!).getByText("Approved a request to join"));
  assert.match(approved!.textContent ?? "", /Olivia · Carol · carol@corp\.test · /);
  assert.ok(within(rejoined!).getByText("Added a removed member back"));
  assert.match(rejoined!.textContent ?? "", /Olivia · bob · /, "the person's account name when they have no display name");
  assert.ok(within(unknown!).getByText("something.new_upstream"), "a type with no words shows as recorded");
  assert.match(unknown!.textContent ?? "", /System · /, "done by the system");
  assert.ok(within(unknown!).getByText("Failed"));

  fireEvent.click(screen.getByTestId("audit-log-load-more"));
  await waitFor(() => assert.equal(screen.getAllByTestId("audit-log-event").length, 4));
  assert.deepEqual(requests[1], { limit: AUDIT_LOG_PAGE_SIZE, cursor: "c-2" });
  assert.ok(within(screen.getAllByTestId("audit-log-event")[3]!).getByText("Removed a member"));
  assert.ok(screen.queryByTestId("audit-log-load-more") === null, "no more pages");
});

test("the filter asks the route for one category and starts again from the newest", async () => {
  asRole("admin");
  const requests = stubAuditEvents((params) => params.category === "sso"
    ? { events: [], nextCursor: null, people: {} }
    : { events: [event("e1", "membership.removed")], nextCursor: "c-2", people });
  render(<TestIntlProvider><AuditLogSection /></TestIntlProvider>);
  await screen.findByTestId("audit-log-event");

  fireEvent.click(screen.getByRole("combobox", { name: "Event type" }));
  const sso = await screen.findByRole("option", { name: "Single sign-on" });
  fireEvent.pointerDown(sso, { pointerType: "mouse" });
  fireEvent.click(sso);
  await screen.findByText("No events yet.");
  assert.deepEqual(requests.at(-1), { limit: AUDIT_LOG_PAGE_SIZE, category: "sso" });
  assert.equal(screen.queryAllByTestId("audit-log-event").length, 0);
  assert.ok(screen.queryByTestId("audit-log-load-more") === null, "no Load more");
});

test("a failed read says so; a member does not see the section at all", async () => {
  asRole("owner");
  stubAuditEvents(() => { throw new Error("boom"); });
  render(<TestIntlProvider locale="zh-cn"><AuditLogSection /></TestIntlProvider>);
  await screen.findByText("加载审计日志失败，请重试。");
  cleanup();

  asRole("member");
  const requests = stubAuditEvents(() => ({ events: [], nextCursor: null, people: {} }));
  render(<TestIntlProvider><AuditLogSection /></TestIntlProvider>);
  assert.ok(screen.queryByTestId("audit-log") === null, "no section");
  assert.deepEqual(requests, [], "and nothing is read");
});

test("what an event was done to: the person, the admission's name and email, a role change, a plan change's own words", () => {
  assert.equal(auditEventTargetSummary(event("e", "membership.removed"), people, "en"), "bob");
  assert.equal(auditEventTargetSummary(event("e", "feishu_admission.preallowed_added", { targetType: "feishu_admission", targetId: null, metadata: { email: "dave@corp.test" } }), people, "en"), "dave@corp.test");
  assert.equal(auditEventTargetSummary(event("e", "membership.role_changed", { metadata: { previousRole: "member", nextRole: "admin" } }), people, "en"), "bob · member → admin");
  assert.equal(auditEventTargetSummary(event("e", "feishu_admission.rejected", { targetType: "feishu_admission", targetId: null, metadata: { unionId: "on_x" } }), people, "en"), "on_x");
  assert.equal(auditEventTargetSummary(event("e", "server.plan_changed", { summary: { zh: "套餐改为团队版", en: "Plan changed to Team" } }), people, "zh-cn"), "套餐改为团队版");
  assert.equal(auditEventTargetSummary(event("e", "server.profile_updated", { targetType: "server", targetId: SERVER_ID }), {}, "en"), null);
});
