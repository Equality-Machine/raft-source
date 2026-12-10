// This fork: the internal Raft (store/raftInternal.ts) has one Server. Someone in none is told to
// ask an admin instead of being offered to create one, nobody is offered a new Server, its Danger
// Zone (delete, leave) is gone, and nothing offers to share a channel outside it. With the switch
// off, each of these is as upstream has it.
import assert from "node:assert/strict";
import "./helpers/domSetup";
import { cleanup, render, renderHook, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, test } from "vitest";
import ServerSelector from "../src/components/auth/ServerSelector";
import { useExternalChannelCreateAccess, useExternalInviteAccess } from "../src/components/channel/externalInvites";
import { useGuestConnectEntry } from "../src/components/channel/memberConnect";
import { DangerZoneSection } from "../src/features/settings/server/DangerZoneSection";
import { IntlProviderWrapper } from "../src/i18n/IntlProviderWrapper";
import { LocaleProvider } from "../src/i18n/LocaleProvider";
import { useAuthStore } from "../src/store/authStore";
import type { Channel } from "../src/store/channelStore";
import { setRaftInternalForTests } from "../src/store/raftInternal";
import { useServerStore } from "../src/store/serverStore";
import type { Server } from "../src/store/serverStore";

afterEach(() => {
  cleanup();
  setRaftInternalForTests(false);
  useServerStore.setState({ current: null, servers: [], members: [], loading: false } as never);
  useAuthStore.setState({ user: null } as never);
});

function server(role: Server["role"], overrides: Partial<Server> = {}): Server {
  return {
    id: "server-1", name: "efflora", avatarUrl: null, slug: "efflora", ownerId: "user-1", onboardingAgentId: null,
    hideHumansFromMembers: false, plan: "founder", planDowngradedAt: null, role, createdAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  };
}

function seed(servers: Server[], current: Server | null = servers[0] ?? null) {
  useServerStore.setState({ servers, current, members: [], loading: false, createServer: async () => servers[0] } as never);
  useAuthStore.setState({ user: { id: "user-1", name: "Kirby", email: "kirby@example.test", displayName: null, avatarUrl: null }, logout: () => {} } as never);
}

function wrap(children: React.ReactNode) {
  return render(
    <LocaleProvider>
      <IntlProviderWrapper>
        <MemoryRouter initialEntries={["/s/efflora"]}>{children}</MemoryRouter>
      </IntlProviderWrapper>
    </LocaleProvider>,
  );
}

test("someone in no Server is told to ask an admin, with no way to create one", () => {
  setRaftInternalForTests(true);
  seed([]);
  wrap(<ServerSelector onSelect={() => {}} />);
  assert.ok(screen.getByTestId("server-selector-internal-no-server"));
  assert.ok(screen.getByText("You're not in a server yet"));
  assert.ok(screen.getByText("Ask an admin to add you, then sign in again."));
  assert.ok(screen.getByText("Sign out"));
  assert.ok(screen.queryByRole("textbox") === null, "no create form");
});

test("off, someone in no Server is offered to create their first", () => {
  seed([]);
  wrap(<ServerSelector onSelect={() => {}} />);
  assert.ok(screen.queryByTestId("server-selector-internal-no-server") === null);
  assert.ok(screen.getAllByRole("textbox").length > 0, "the create form");
});

test("the picker lists the Servers without + Create new server; off, it offers it", () => {
  setRaftInternalForTests(true);
  seed([server("member"), server("member", { id: "server-2", name: "Other", slug: "other" })]);
  const view = wrap(<ServerSelector onSelect={() => {}} />);
  assert.ok(screen.getByTestId("server-selector-list"));
  assert.ok(screen.queryByRole("button", { name: "+ Create new server" }) === null);
  view.unmount();

  setRaftInternalForTests(false);
  wrap(<ServerSelector onSelect={() => {}} />);
  assert.ok(screen.getByRole("button", { name: "+ Create new server" }));
});

test("the Danger Zone (delete, leave) is gone; off, an owner sees Delete and a member Leave", () => {
  setRaftInternalForTests(true);
  for (const role of ["owner", "member"] as const) {
    seed([server(role)]);
    const view = wrap(<DangerZoneSection />);
    assert.ok(screen.queryByTestId("server-danger-delete-button") === null, role);
    assert.ok(screen.queryByTestId("server-danger-leave-button") === null, role);
    view.unmount();
  }

  setRaftInternalForTests(false);
  seed([server("owner")]);
  const owner = wrap(<DangerZoneSection />);
  assert.ok(screen.getByTestId("server-danger-delete-button"));
  owner.unmount();
  seed([server("member")]);
  wrap(<DangerZoneSection />);
  assert.ok(screen.getByTestId("server-danger-leave-button"));
});

test("nothing offers to share a channel outside the Server: invite outside, External, a guest's connect", () => {
  const channel = {
    id: "channel-1", serverId: "server-1", name: "launch", description: null, type: "private",
    createdAt: "2026-12-08T00:00:00.000Z", joined: true, activityMuteSupported: false,
  } as Channel;
  const read = () => {
    const { result, unmount } = renderHook(() => ({
      invite: useExternalInviteAccess(channel),
      create: useExternalChannelCreateAccess(),
      guestConnect: useGuestConnectEntry(channel),
    }));
    const value = result.current;
    unmount();
    return value;
  };

  seed([server("owner")]);
  assert.deepEqual([read().invite, read().create], [true, true], "off: an owner may");
  seed([server("guest")]);
  assert.notEqual(read().guestConnect, null, "off: a guest of a private channel connects their server");

  setRaftInternalForTests(true);
  seed([server("owner")]);
  assert.deepEqual([read().invite, read().create], [false, false]);
  seed([server("guest")]);
  assert.equal(read().guestConnect, null);
});
