// This fork: RAFT_INTERNAL_ALLOWED_HOSTS (config/internalAllowedHosts.ts) and where it relaxes the
// private-address checks: Managed MCP (services/managedMcpGateway.ts), App webhooks and the agent
// inbox push (services/appWebhookConfigService.ts, appNotificationDeliveryService postPublicHttps),
// App link previews (services/appLinkPreviewHttp.ts). Only listed hosts, only with RAFT_INTERNAL on,
// and never loopback, link-local (metadata) or the like.
import assert from "node:assert/strict";
import dns from "node:dns";
import { setRaftInternalForTest } from "./raftInternal";
import {
  canonicalIpAddress,
  internalAllowedHostsStartupNote,
  isInternalAllowedDestination,
  isInternalAllowedHostname,
  readInternalAllowedHosts,
} from "./internalAllowedHosts";
import { createSafeFetch, ManagedMcpGatewayError, validateManagedMcpEndpoint } from "../services/managedMcpGateway";
import { probeManagedMcpEndpoint } from "../services/managedMcpProbe";
import { AppWebhookConfigError, isAppWebhookDestinationAllowed, normalizeAppWebhookEndpoint } from "../services/appWebhookConfigService";

const saved = process.env.RAFT_INTERNAL_ALLOWED_HOSTS;
const LIST = "mcp.corp.example, Hooks.Corp.Internal. 10.20.0.15,[FD00:0::15] 169.254.169.254 127.0.0.1 localhost https://x.example *.corp.example 192.168.1.0/24";

afterEach(() => {
  setRaftInternalForTest(null);
  if (saved === undefined) delete process.env.RAFT_INTERNAL_ALLOWED_HOSTS;
  else process.env.RAFT_INTERNAL_ALLOWED_HOSTS = saved;
});

function allowlist(value: string | undefined, internal: boolean) {
  setRaftInternalForTest(internal);
  if (value === undefined) delete process.env.RAFT_INTERNAL_ALLOWED_HOSTS;
  else process.env.RAFT_INTERNAL_ALLOWED_HOSTS = value;
}

describe("RAFT_INTERNAL_ALLOWED_HOSTS", () => {
  it("lists hostnames and addresses as one spelling, and leaves out what it never allows or cannot read", () => {
    allowlist(LIST, true);
    const hosts = readInternalAllowedHosts();
    assert.deepEqual([...hosts.hostnames], ["mcp.corp.example", "hooks.corp.internal"]);
    assert.deepEqual([...hosts.addresses], ["10.20.0.15", "fd00::15"]);
    assert.deepEqual(hosts.ignored.map((entry) => entry.entry), ["169.254.169.254", "127.0.0.1", "localhost", "https://x.example", "*.corp.example", "192.168.1.0/24"]);
    const note = internalAllowedHostsStartupNote() ?? "";
    assert.match(note, /mcp\.corp\.example, hooks\.corp\.internal, 10\.20\.0\.15, fd00::15/);
    assert.match(note, /ignored: 169\.254\.169\.254 \(loopback, link-local/);
    assert.equal(canonicalIpAddress("::ffff:10.20.0.15"), "10.20.0.15");
    assert.equal(canonicalIpAddress("::FFFF:a14:f"), "10.20.0.15");
    assert.equal(canonicalIpAddress("fe80::1%eth0"), "fe80::1");
    assert.equal(canonicalIpAddress("not-an-ip"), null);
  });

  it("is empty with RAFT_INTERNAL off or the variable unset", () => {
    allowlist(LIST, false);
    assert.equal(readInternalAllowedHosts().hostnames.size, 0);
    assert.equal(isInternalAllowedDestination("mcp.corp.example", "10.1.2.3"), false);
    assert.equal(isInternalAllowedDestination(null, "10.20.0.15"), false);
    assert.equal(internalAllowedHostsStartupNote(), null);
    allowlist(undefined, true);
    assert.equal(isInternalAllowedDestination("mcp.corp.example", "10.1.2.3"), false);
    assert.equal(internalAllowedHostsStartupNote(), null);
  });

  it("lets a listed host reach a private address, a listed address be called itself, and nothing else", () => {
    allowlist(LIST, true);
    assert.equal(isInternalAllowedHostname("MCP.corp.example."), true);
    assert.equal(isInternalAllowedHostname("other.corp.example"), false);
    // A listed hostname: any address it resolves to, except the never-relaxed ones.
    assert.equal(isInternalAllowedDestination("mcp.corp.example", "10.1.2.3"), true);
    assert.equal(isInternalAllowedDestination("mcp.corp.example", "192.168.101.7"), true);
    assert.equal(isInternalAllowedDestination("mcp.corp.example", "::ffff:172.16.0.9"), true);
    for (const never of ["127.0.0.1", "169.254.169.254", "0.0.0.0", "224.0.0.1", "::1", "fe80::1", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "::ffff:127.0.0.1"]) {
      assert.equal(isInternalAllowedDestination("mcp.corp.example", never), false, never);
    }
    // A listed address, whatever host name led there.
    assert.equal(isInternalAllowedDestination("anything.example", "10.20.0.15"), true);
    assert.equal(isInternalAllowedDestination(null, "fd00::15"), true);
    // Not listed: no relaxation.
    assert.equal(isInternalAllowedDestination("other.corp.example", "10.1.2.3"), false);
    assert.equal(isInternalAllowedDestination(null, "10.20.0.16"), false);
  });
});

describe("Managed MCP with the allowlist", () => {
  it("validates a listed *.internal host and a listed private IP; everything else stays blocked", () => {
    allowlist("hooks.corp.internal,10.20.0.15", true);
    assert.equal(validateManagedMcpEndpoint("https://hooks.corp.internal/mcp").hostname, "hooks.corp.internal");
    assert.equal(validateManagedMcpEndpoint("https://10.20.0.15/mcp").hostname, "10.20.0.15");
    for (const blocked of ["https://other.corp.internal/mcp", "https://10.20.0.16/mcp", "https://169.254.169.254/latest", "https://localhost/mcp", "https://127.0.0.1/mcp"]) {
      assert.throws(() => validateManagedMcpEndpoint(blocked), ManagedMcpGatewayError, blocked);
    }
    allowlist("hooks.corp.internal,10.20.0.15", false);
    assert.throws(() => validateManagedMcpEndpoint("https://hooks.corp.internal/mcp"), ManagedMcpGatewayError);
    assert.throws(() => validateManagedMcpEndpoint("https://10.20.0.15/mcp"), ManagedMcpGatewayError);
  });

  it("lets a listed host's DNS answer be private at connect time, never another host's or a metadata address", async () => {
    const lookup = vi.spyOn(dns.promises, "lookup");
    try {
      allowlist("mcp.corp.example", true);
      const refusedByPolicy = (error: unknown) => error instanceof TypeError && (error.cause as NodeJS.ErrnoException | undefined)?.code === "EACCES";
      const shared = createSafeFetch();
      try {
        // Listed host, private address: the policy lets the connection start. Nothing listens
        // there, so it ends some other way (unreachable, or this test's 300 ms abort).
        lookup.mockResolvedValue([{ address: "10.9.8.7", family: 4 }] as never);
        await assert.rejects(shared.fetch("https://mcp.corp.example/mcp", { signal: AbortSignal.timeout(300) }), (error: unknown) => !refusedByPolicy(error));
        // Another host resolving there: refused by the policy before any connection.
        await assert.rejects(shared.fetch("https://other.corp.example/mcp"), refusedByPolicy);
      } finally {
        await shared.close();
      }
      // Same host resolving to the metadata service: blocked.
      lookup.mockResolvedValue([{ address: "169.254.169.254", family: 4 }] as never);
      assert.equal((await probeManagedMcpEndpoint("https://mcp.corp.example/mcp")).error?.code, "managed_mcp_endpoint_blocked");
      // Another host resolving privately: blocked.
      lookup.mockResolvedValue([{ address: "10.9.8.7", family: 4 }] as never);
      assert.equal((await probeManagedMcpEndpoint("https://other.corp.example/mcp")).error?.code, "managed_mcp_endpoint_blocked");
      // RAFT_INTERNAL off: the listed host is blocked like any other.
      allowlist("mcp.corp.example", false);
      assert.equal((await probeManagedMcpEndpoint("https://mcp.corp.example/mcp")).error?.code, "managed_mcp_endpoint_blocked");
    } finally {
      lookup.mockRestore();
    }
  });
});

describe("App webhooks with the allowlist", () => {
  it("accepts a listed private IP endpoint; connections may reach what the allowlist lets that host reach", () => {
    allowlist("hooks.corp.example,10.20.0.15", true);
    assert.equal(normalizeAppWebhookEndpoint("https://10.20.0.15/raft"), "https://10.20.0.15/raft");
    assert.throws(() => normalizeAppWebhookEndpoint("https://10.20.0.16/raft"), AppWebhookConfigError);
    assert.throws(() => normalizeAppWebhookEndpoint("https://localhost/raft"), AppWebhookConfigError);
    assert.equal(isAppWebhookDestinationAllowed("10.1.1.1", "hooks.corp.example"), true);
    assert.equal(isAppWebhookDestinationAllowed("10.1.1.1", "evil.example"), false);
    assert.equal(isAppWebhookDestinationAllowed("169.254.169.254", "hooks.corp.example"), false);
    assert.equal(isAppWebhookDestinationAllowed("93.184.216.34", "evil.example"), true, "public stays public");
    allowlist("hooks.corp.example,10.20.0.15", false);
    assert.throws(() => normalizeAppWebhookEndpoint("https://10.20.0.15/raft"), AppWebhookConfigError);
    assert.equal(isAppWebhookDestinationAllowed("10.1.1.1", "hooks.corp.example"), false);
  });
});
