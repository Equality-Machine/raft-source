import assert from "node:assert/strict";

const admitBySso = vi.fn();
const getServerBySlug = vi.fn();
const triggerNewMemberOnboarding = vi.fn(async () => {});
const triggerAllChannelUnlockOnboarding = vi.fn(async () => {});
const kickAppNotificationDelivery = vi.fn();

class FakeDeploymentUserLimitError extends Error {}

vi.mock("./inviteService", () => ({ admitBySso }));
vi.mock("./serverService", () => ({ getServerBySlug }));
vi.mock("./onboardingService", () => ({ triggerNewMemberOnboarding, triggerAllChannelUnlockOnboarding }));
vi.mock("./appNotificationDeliveryService", () => ({ kickAppNotificationDelivery }));
vi.mock("./deploymentUserLimit", () => ({ DeploymentUserLimitError: FakeDeploymentUserLimitError }));
vi.mock("../tracing/safeErrorLog", () => ({ serializeErrorForLog: (err: unknown) => String(err) }));

const { autoJoinReturnTo, autoJoinServerAfterSignIn, autoJoinServerSlug } = await import("./autoJoinServer");

const saved = process.env.AUTO_JOIN_SERVER_SLUG;

function fakeIo() {
  const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
  const io = { to: (room: string) => ({ emit: (event: string, payload: unknown) => emitted.push({ room, event, payload }) }) };
  return { io: io as never, emitted };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  process.env.AUTO_JOIN_SERVER_SLUG = "efflora";
  getServerBySlug.mockResolvedValue({ id: "srv-1", slug: "efflora" });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.AUTO_JOIN_SERVER_SLUG;
  else process.env.AUTO_JOIN_SERVER_SLUG = saved;
});

describe("auto-join the deployment's Server", () => {
  it("reads the slug, with or without a leading slash; unset means off", async () => {
    assert.equal(autoJoinServerSlug(), "efflora");
    process.env.AUTO_JOIN_SERVER_SLUG = " /efflora ";
    assert.equal(autoJoinServerSlug(), "efflora");
    delete process.env.AUTO_JOIN_SERVER_SLUG;
    assert.equal(autoJoinServerSlug(), null);
    assert.equal(await autoJoinServerAfterSignIn({}, "u1"), null);
    assert.equal(admitBySso.mock.calls.length, 0);
  });

  it("joins a new person as a member and announces it", async () => {
    admitBySso.mockResolvedValue({ kind: "joined" });
    const { io, emitted } = fakeIo();
    assert.equal(await autoJoinServerAfterSignIn({ io, agentOrchestrator: {} as never }, "u1"), "efflora");
    assert.deepEqual(admitBySso.mock.calls[0]![0], { serverId: "srv-1", userId: "u1" });
    assert.deepEqual(emitted, [{ room: "server:srv-1", event: "server:member-added", payload: { serverId: "srv-1", userId: "u1" } }]);
    assert.equal(kickAppNotificationDelivery.mock.calls.length, 1);
    assert.equal(triggerNewMemberOnboarding.mock.calls.length, 1);
  });

  it("leaves an existing member alone", async () => {
    admitBySso.mockResolvedValue({ kind: "already_member" });
    const { io, emitted } = fakeIo();
    assert.equal(await autoJoinServerAfterSignIn({ io }, "u1"), "efflora");
    assert.equal(emitted.length, 0);
    assert.equal(kickAppNotificationDelivery.mock.calls.length, 0);
  });

  it("never fails the sign-in: the user limit, a removed person, a missing Server, any error", async () => {
    admitBySso.mockRejectedValueOnce(new FakeDeploymentUserLimitError("limit"));
    assert.equal(await autoJoinServerAfterSignIn({}, "u6"), null);
    admitBySso.mockResolvedValueOnce({ kind: "rejoin_needs_invite" });
    assert.equal(await autoJoinServerAfterSignIn({}, "u7"), null);
    admitBySso.mockRejectedValueOnce(new Error("db down"));
    assert.equal(await autoJoinServerAfterSignIn({}, "u8"), null);
    getServerBySlug.mockResolvedValueOnce(null);
    assert.equal(await autoJoinServerAfterSignIn({}, "u9"), null);
  });

  it("sends a sign-in from the root to the Server, and keeps any other return path", () => {
    assert.equal(autoJoinReturnTo(undefined, "efflora"), "/s/efflora");
    assert.equal(autoJoinReturnTo("/", "efflora"), "/s/efflora");
    assert.equal(autoJoinReturnTo("/s/other/channel/c1", "efflora"), "/s/other/channel/c1");
    assert.equal(autoJoinReturnTo("/", null), "/");
    assert.equal(autoJoinReturnTo(undefined, null), undefined);
  });
});
