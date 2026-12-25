import dns from 'node:dns/promises';
import net from 'node:net';

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

export type LookupFn = (
  hostname: string,
  options: { all: true; verbatim?: boolean },
) => Promise<Array<{ address: string; family: number }>>;

const BLOCKED_EXACT_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
];

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function inIpv4Cidr(ipInt: number, base: string, prefixLen: number): boolean {
  const baseInt = ipv4ToInt(base);
  if (baseInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

const BLOCKED_IPV4_CIDRS: Array<[string, number]> = [
  ['0.0.0.0', 8],       // Current network / unspecified
  ['10.0.0.0', 8],      // RFC1918
  ['100.64.0.0', 10],   // CGNAT (RFC6598)
  ['127.0.0.0', 8],     // Loopback
  ['169.254.0.0', 16],  // Link-local & cloud metadata
  ['172.16.0.0', 12],   // RFC1918 + Docker bridges
  ['192.0.0.0', 24],    // IETF protocol assignments
  ['192.0.2.0', 24],    // TEST-NET-1
  ['192.168.0.0', 16],  // RFC1918
  ['198.18.0.0', 15],   // Benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24],  // TEST-NET-3
  ['224.0.0.0', 4],     // Multicast
  ['240.0.0.0', 4],     // Reserved / broadcast
];

function isPrivateIpv4(ip: string): boolean {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true; // Fail closed on unparseable IPv4
  return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => inIpv4Cidr(ipInt, base, prefix));
}

function expandIpv6(raw: string): number[] | null {
  // Strip brackets and zone index (e.g. %eth0)
  const ip = raw.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();

  // Handle dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254)
  let normalized = ip;
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const ipv4Part = normalized.slice(lastColon + 1);
    const v4Int = ipv4ToInt(ipv4Part);
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };

  const left = parseGroups(halves[0]);
  if (left === null) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseGroups(halves[1]);
  if (right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv6(ip: string): boolean {
  const groups = expandIpv6(ip);
  if (!groups) return true; // Fail closed on unparseable IPv6

  // ::/128 (unspecified) and ::1/128 (loopback)
  const firstSevenZero =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0;
  if (firstSevenZero && (groups[7] === 0 || groups[7] === 1)) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  const firstFiveZero =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0;
  if (firstFiveZero && groups[5] === 0xffff) {
    const v4Int = ((groups[6] << 16) | groups[7]) >>> 0;
    const v4Str = [
      (v4Int >>> 24) & 0xff,
      (v4Int >>> 16) & 0xff,
      (v4Int >>> 8) & 0xff,
      v4Int & 0xff,
    ].join('.');
    return isPrivateIpv4(v4Str);
  }

  // ::ffff:0:0:0/96 (IPv4-translated IPv6, RFC 2765)
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0xffff &&
    groups[5] === 0
  ) {
    return true;
  }

  // IPv4-compatible IPv6 (::/96)
  if (firstFiveZero && groups[5] === 0) {
    return true;
  }

  // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) {
    return true;
  }

  // 6to4 prefix 2002::/16 (RFC 3056, embeds IPv4 in groups[1..2])
  if (groups[0] === 0x2002) {
    return true;
  }

  // Teredo tunneling prefix 2001::/32 (RFC 4380)
  if (groups[0] === 0x2001 && groups[1] === 0x0000) {
    return true;
  }

  // ORCHID / ORCHIDv2 (2001:10::/28, 2001:20::/28)
  if (groups[0] === 0x2001 && ((groups[1] & 0xfff0) === 0x0010 || (groups[1] & 0xfff0) === 0x0020)) {
    return true;
  }

  // Discard prefix 100::/64
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
    return true;
  }

  // Documentation 2001:db8::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) {
    return true;
  }

  // Unique local fc00::/7
  if ((groups[0] & 0xfe00) === 0xfc00) {
    return true;
  }

  // Link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfe80) {
    return true;
  }

  // Site-local (deprecated) fec0::/10
  if ((groups[0] & 0xffc0) === 0xfec0) {
    return true;
  }

  // Multicast ff00::/8
  if ((groups[0] & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

/**
 * Returns true if the given IPv4 or IPv6 literal is private, loopback,
 * link-local, metadata, multicast, reserved, or unparseable (fail-closed).
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '').split('%')[0];
  const version = net.isIP(cleaned);
  if (version === 4) return isPrivateIpv4(cleaned);
  if (version === 6) return isPrivateIpv6(cleaned);
  return true; // Fail closed
}

/**
 * Synchronous structural SSRF check suitable for Zod schema validation and
 * pre-DNS URL validation.
 */
export function validateOutboundUrlSync(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfError('Invalid outbound URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new SsrfError(`Outbound URL scheme '${parsed.protocol}' is not allowed; only https: is permitted`);
  }

  if (parsed.username || parsed.password) {
    throw new SsrfError('Outbound URL must not contain embedded credentials');
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const hostname = rawHost.replace(/\.+$/, '');

  if (!hostname) {
    throw new SsrfError('Outbound URL must include a hostname');
  }

  if (
    BLOCKED_EXACT_HOSTNAMES.has(hostname) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    throw new SsrfError(`Outbound URL hostname '${hostname}' is blocked`);
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new SsrfError(`Outbound URL target IP '${hostname}' is private or reserved`);
    }
    return parsed;
  }

  // Block single-label internal hostnames (e.g. Docker service names like
  // `shared-vpn`, `shared-redis`, `klevar-docs-api`, `notification-hub`).
  if (!hostname.includes('.')) {
    throw new SsrfError(`Outbound URL hostname '${hostname}' must be a public FQDN`);
  }

  return parsed;
}

/**
 * Full async SSRF validation: validates URL syntax/scheme/hostname, resolves
 * DNS (fail-closed on empty/error), and rejects any target resolving to a
 * private, loopback, link-local, metadata, or reserved IP.
 */
export async function validateOutboundUrl(
  rawUrl: string,
  lookupFn: LookupFn = dns.lookup,
): Promise<{ url: URL; addresses: string[] }> {
  const url = validateOutboundUrlSync(rawUrl);
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

  if (net.isIP(hostname) !== 0) {
    return { url, addresses: [hostname] };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(hostname, { all: true, verbatim: true });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new SsrfError(`DNS resolution failed for '${hostname}': ${reason}`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new SsrfError(`DNS resolution returned no addresses for '${hostname}'`);
  }

  const addresses: string[] = [];
  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new SsrfError(
        `Outbound URL hostname '${hostname}' resolved to blocked IP '${record.address}'`,
      );
    }
    addresses.push(record.address);
  }

  return { url, addresses };
}
