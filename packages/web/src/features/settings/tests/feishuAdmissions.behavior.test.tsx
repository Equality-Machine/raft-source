// This fork: the internal Raft's admin approval of Feishu sign-ins (server routes/feishuAdmissions.ts)
// and the Raft License's notice. Off (RAFT_INTERNAL unset), Settings is upstream's. The API is
// stubbed at the axios client.
import assert from "node:assert/strict";
import "../../../../tests/helpers/domSetup";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import api from "../../../api/client";
import { TestIntlProvider } from "../../../../tests/helpers/intl";
import { FeishuAdmissionsPanel } from "../../../components/settings/FeishuAdmissionsPanel";
import SocialAuthCallbackPage from "../../../components/auth/SocialAuthCallbackPage";
import { AboutSection } from "../about/AboutSection";
import { setRaftInternalForTests } from "../../../store/raftInternal";
import { describeDesktopSignInFailure } from "../../../utils/desktopOAuth";
import { createIntl } from "react-intl";
import { mergedMessages } from "../../../i18n/messages";

const originalGet = api.get;
const originalPost = api.post;
const originalDelete = api.delete;

afterEach(() => {
  cleanup();
  api.get = originalGet;
  api.post = originalPost;
  api.delete = originalDelete;
  setRaftInternalForTests(false);
  window.history.replaceState({}, "", "/");
});

const BASE = "/servers/server-1/feishu-admissions";

function httpError(status: number, data: Record<string, unknown>) {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}

type Request = { unionId: string; name: string; email: string | null; status: string; lastRequestedAt: string; preallowedEmail: string | null; accountUserId: string | null };

function stubAdmissions(state: { requests: Request[]; preallowed: Array<{ email: string; addedAt: string; usedAt: string | null }> }, post: (url: string, body: unknown) => unknown = () => ({ ok: true })) {
  const calls: string[] = [];
  api.get = (async (url: string) => {
    assert.equal(url, BASE);
    calls.push(`GET ${url}`);
    return { data: state };
  }) as typeof api.get;
  api.post = (async (url: string, body?: unknown) => {
    calls.push(`POST ${url} ${body === undefined ? "" : JSON.stringify(body)}`.trim());
    return { data: post(url, body) };
  }) as typeof api.post;
  api.delete = (async (url: string) => {
    calls.push(`DELETE ${url}`);
    return { data: { ok: true } };
  }) as typeof api.delete;
  return calls;
}

const ALICE: Request = { unionId: "on_alice", name: "Alice", email: "alice@corp.test", status: "pending", lastRequestedAt: "2026-12-09T10:00:00.000Z", preallowedEmail: null, accountUserId: null };

test("an admin sees who asked to join and approves them; the list is read again", async () => {
  const state = { requests: [ALICE], preallowed: [] };
  const calls = stubAdmissions(state, (url) => {
    if (url.endsWith("/approve")) state.requests = [{ ...ALICE, status: "approved" }];
    return { ok: true };
  });
  render(<TestIntlProvider locale="zh-cn"><FeishuAdmissionsPanel serverId="server-1" /></TestIntlProvider>);
  const row = await screen.findByTestId("feishu-admission-request");
  assert.ok(within(row).getByText("Alice"));
  assert.ok(within(row).getByText("待批准"));
  fireEvent.click(within(row).getByRole("button", { name: "批准" }));
  await waitFor(() => assert.ok(within(screen.getByTestId("feishu-admission-request")).getByText("已批准")));
  assert.deepEqual(calls, [`GET ${BASE}`, `POST ${BASE}/on_alice/approve`, `GET ${BASE}`]);
});

test("an email let in ahead of time is sent trimmed; a full deployment says so with the License contact", async () => {
  const state = { requests: [], preallowed: [] };
  const calls = stubAdmissions(state, () => {
    throw httpError(403, { code: "deployment_user_limit_reached", error: "This deployment is at its user limit." });
  });
  render(<TestIntlProvider><FeishuAdmissionsPanel serverId="server-1" /></TestIntlProvider>);
  await screen.findByText("No requests yet.");
  const input = screen.getByRole("textbox", { name: "Let in ahead of time" });
  fireEvent.change(input, { target: { value: "not an email" } });
  assert.equal(screen.getByRole("button", { name: "Add" }).hasAttribute("disabled"), true);
  fireEvent.change(input, { target: { value: "  bob@corp.test " } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  await waitFor(() => assert.ok(calls.includes(`POST ${BASE}/preallowed {"email":"bob@corp.test"}`)));
  const banner = await screen.findByRole("link", { name: /@/ });
  assert.match(banner.getAttribute("href") ?? "", /^mailto:/);
});

test("the sign-in callback says a request was sent, rather than that sign-in failed", async () => {
  window.history.replaceState({}, "", "/?auth_callback=social&provider=feishu&mode=login&error=feishu_admission_pending");
  render(<TestIntlProvider locale="zh-cn"><SocialAuthCallbackPage /></TestIntlProvider>);
  assert.ok(await screen.findByText("已提交申请"));
  assert.ok(screen.getByText("已提交申请，等管理员批准。批准后再用飞书登录一次即可。"));
});

test("Raft Desktop's sign-in names the admission reasons", () => {
  const intl = createIntl({ locale: "zh-tw", messages: mergedMessages("zh-tw") });
  assert.equal(
    describeDesktopSignInFailure(new Error("oauth_provider_error:feishu_admission_rejected"), "Feishu", intl.formatMessage),
    "管理員沒有核准你的申請。如有疑問，請聯絡管理員。",
  );
});

test("Settings → About carries the Raft Community Edition notice on the internal Raft only", () => {
  const { unmount } = render(<TestIntlProvider><AboutSection appVersion="1.2.3" showWorkspace={false} /></TestIntlProvider>);
  assert.ok(screen.queryByTestId("raft-community-edition-notice") === null, "no notice when off");
  unmount();
  setRaftInternalForTests(true);
  render(<TestIntlProvider><AboutSection appVersion="1.2.3" showWorkspace={false} /></TestIntlProvider>);
  assert.equal(screen.getByTestId("raft-community-edition-notice").textContent, "Powered by Raft Community Edition");
});

// ── PR-E: Re-add, and the internal Raft's own words at the user limit ──

test("someone removed from the Server is marked so and added back with Re-add; an older Feishu account is listed too", async () => {
  setRaftInternalForTests(true);
  const removed: Request & { inServer: boolean; removedFromServer: boolean } = { ...ALICE, status: "approved", accountUserId: "u-alice", inServer: false, removedFromServer: true };
  const state: { requests: Request[]; preallowed: never[]; removedMembers: unknown[] } = {
    requests: [removed, { ...ALICE, unionId: "on_bob", name: "Bob", status: "approved", accountUserId: "u-bob", inServer: true, removedFromServer: false } as Request],
    preallowed: [],
    removedMembers: [{ unionId: "on_erin", userId: "u-erin", name: "Erin", email: "erin@corp.test", avatarUrl: null, removedAt: "2026-12-09T09:00:00.000Z" }],
  };
  const calls = stubAdmissions(state as never, (url) => {
    if (url.endsWith("/on_alice/rejoin")) state.requests = [{ ...removed, inServer: true, removedFromServer: false } as Request, state.requests[1]!];
    return { ok: true, userId: "u-alice", alreadyMember: false };
  });
  render(<TestIntlProvider><FeishuAdmissionsPanel serverId="server-1" /></TestIntlProvider>);
  const [alice, bob] = await screen.findAllByTestId("feishu-admission-request");
  assert.ok(within(alice!).getByText("Removed"));
  assert.ok(within(bob!).queryByRole("button", { name: "Re-add" }) === null, "Bob is a member: nothing to add back");
  const erin = screen.getByTestId("feishu-admission-removed-member");
  assert.ok(within(erin).getByText("Erin"));
  assert.ok(within(erin).getByRole("button", { name: "Re-add" }));

  fireEvent.click(within(alice!).getByRole("button", { name: "Re-add" }));
  await waitFor(() => assert.ok(within(screen.getAllByTestId("feishu-admission-request")[0]!).queryByText("Removed") === null));
  assert.deepEqual(calls, [`GET ${BASE}`, `POST ${BASE}/on_alice/rejoin`, `GET ${BASE}`]);
});

test("on the internal Raft a full deployment says so without the Raft License or its address", async () => {
  setRaftInternalForTests(true);
  const state = { requests: [{ ...ALICE, status: "approved", accountUserId: "u-alice", inServer: false, removedFromServer: true } as Request], preallowed: [] };
  stubAdmissions(state, () => {
    throw httpError(403, { code: "deployment_user_limit_reached", error: "This deployment is at its user limit." });
  });
  render(<TestIntlProvider locale="zh-cn"><FeishuAdmissionsPanel serverId="server-1" /></TestIntlProvider>);
  const row = await screen.findByTestId("feishu-admission-request");
  fireEvent.click(within(row).getByRole("button", { name: "重新加入" }));
  await screen.findByText("已达到本部署的人数上限，请联系管理员。");
  assert.ok(screen.queryByRole("link", { name: /@/ }) === null, "no mail link");
  assert.ok(!document.body.textContent?.includes("Raft License"));
});
