// This fork: RAFT_INTERNAL_ALLOWED_HOSTS, the company's own hosts the internal Raft may call although
// they sit on a private network: a Managed MCP server (services/managedMcpGateway.ts), an App's
// webhook or the agent inbox push (services/appWebhookConfigService.ts, appNotificationDeliveryService
// postPublicHttps), an App's link preview callback (services/appLinkPreviewHttp.ts).
//
//   RAFT_INTERNAL_ALLOWED_HOSTS=mcp.corp.example,10.20.0.15,fd00::15
//
// Comma (or space) separated hostnames and IPv4/IPv6 addresses, matched exactly and without case:
// no wildcards, no ports, no CIDR. A listed hostname may resolve to a private address; a listed
// address may be called itself. Read only with RAFT_INTERNAL on; unset (the default) it relaxes
// nothing, and off, nothing at all changes.
//
// Never relaxed, listed or not: loopback, link-local (169.254/16 holds cloud metadata services),
// unspecified, multicast and reserved addresses, and the IPv6 forms that carry an IPv4 address
// (NAT64, 6to4, IPv4-compatible) and so could reach any of those. `localhost` is never a host here.
import { BlockList, isIP } from "node:net";
import { isRaftInternal } from "./raftInternal";

export interface InternalAllowedHosts {
  hostnames: ReadonlySet<string>;
  addresses: ReadonlySet<string>;
  /** Entries left out, with why (shown at startup: internalAllowedHostsStartupNote). */
  ignored: ReadonlyArray<{ entry: string; reason: string }>;
}

const EMPTY: InternalAllowedHosts = { hostnames: new Set(), addresses: new Set(), ignored: [] };

const NEVER_RELAXED = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) NEVER_RELAXED.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
  ["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16], ["fe80::", 10], ["ff00::", 8],
] as const) NEVER_RELAXED.addSubnet(network, prefix, "ipv6");

const HOSTNAME = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?)*$/u;

/**
 * An IP address in one spelling (IPv6 compressed and lowercase, an IPv4-mapped IPv6 address as its
 * IPv4 address, no zone or brackets), or null for anything else.
 */
export function canonicalIpAddress(raw: string): string | null {
  const value = raw.trim().toLowerCase().replace(/^\[|\]$/gu, "").split("%")[0] ?? "";
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return null;
  const compressed = new URL(`http://[${value}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(compressed);
  if (!mapped) return compressed;
  const high = Number.parseInt(mapped[1]!, 16);
  const low = Number.parseInt(mapped[2]!, 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
}

function isNeverRelaxed(address: string): boolean {
  return NEVER_RELAXED.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");
}

let cached: { raw: string; hosts: InternalAllowedHosts } | null = null;

function parse(raw: string): InternalAllowedHosts {
  const hostnames = new Set<string>();
  const addresses = new Set<string>();
  const ignored: Array<{ entry: string; reason: string }> = [];
  for (const entry of raw.split(/[\s,]+/u).filter(Boolean)) {
    const address = canonicalIpAddress(entry);
    if (address) {
      if (isNeverRelaxed(address)) ignored.push({ entry, reason: "loopback, link-local, multicast or reserved addresses are never allowed" });
      else addresses.add(address);
      continue;
    }
    const hostname = normalizeHostname(entry);
    if (hostname === "localhost" || hostname.endsWith(".localhost")) {
      ignored.push({ entry, reason: "localhost is never allowed" });
    } else if (!HOSTNAME.test(hostname) || hostname.length > 253) {
      ignored.push({ entry, reason: "not a hostname or an IP address (no scheme, port, path, wildcard or CIDR)" });
    } else {
      hostnames.add(hostname);
    }
  }
  return { hostnames, addresses, ignored };
}

/** The allowlist in force: empty unless RAFT_INTERNAL is on and RAFT_INTERNAL_ALLOWED_HOSTS lists something. */
export function readInternalAllowedHosts(env: NodeJS.ProcessEnv = process.env): InternalAllowedHosts {
  if (!isRaftInternal(env)) return EMPTY;
  const raw = env.RAFT_INTERNAL_ALLOWED_HOSTS?.trim() ?? "";
  if (!raw) return EMPTY;
  if (cached?.raw !== raw) cached = { raw, hosts: parse(raw) };
  return cached.hosts;
}

/** A listed hostname: its URL may use a name the public checks refuse (`*.internal`, `*.local`). */
export function isInternalAllowedHostname(hostname: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const hosts = readInternalAllowedHosts(env);
  return hosts.hostnames.size > 0 && hosts.hostnames.has(normalizeHostname(hostname));
}

/**
 * Whether a connection to `address` (made for a URL whose host is `hostname`; for an IP URL, the
 * address itself) passes although the address is not public: the address is listed, or the
 * hostname is, and the address is not one that is never relaxed.
 */
export function isInternalAllowedDestination(
  hostname: string | null | undefined,
  address: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const hosts = readInternalAllowedHosts(env);
  if (hosts.hostnames.size === 0 && hosts.addresses.size === 0) return false;
  const canonical = canonicalIpAddress(address);
  if (!canonical || isNeverRelaxed(canonical)) return false;
  if (hosts.addresses.has(canonical)) return true;
  return !!hostname && hosts.hostnames.has(normalizeHostname(hostname));
}

/** One line for the server's start: what the allowlist lets through and what it left out; null when unset. */
export function internalAllowedHostsStartupNote(env: NodeJS.ProcessEnv = process.env): string | null {
  const hosts = readInternalAllowedHosts(env);
  const allowed = [...hosts.hostnames, ...hosts.addresses];
  if (allowed.length === 0 && hosts.ignored.length === 0) return null;
  const ignored = hosts.ignored.map(({ entry, reason }) => `${entry} (${reason})`);
  return `[internal-allowed-hosts] private-network hosts Raft may call: ${allowed.join(", ") || "none"}`
    + (ignored.length > 0 ? `; ignored: ${ignored.join("; ")}` : "");
}
