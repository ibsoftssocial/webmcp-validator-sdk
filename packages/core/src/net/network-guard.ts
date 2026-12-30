import dns from 'node:dns';
import net from 'node:net';

/** Shown whenever a scan is refused because of where it would connect */
export const PRIVATE_ADDRESS_MESSAGE = 'Private or reserved addresses are not allowed';

/** Thrown when a request is refused because of its URL scheme or destination address */
export class BlockedAddressError extends Error {
  readonly code = 'ERR_BLOCKED_ADDRESS';

  constructor(message: string) {
    super(message);
    this.name = 'BlockedAddressError';
  }
}

export interface NetworkGuardOptions {
  /**
   * Allow a target that is itself localhost, a private address or a reserved address (default: false).
   * A public target can never reach those addresses, even with this on.
   */
  allowPrivateNetwork?: boolean;
}

const nonPublicIPv4 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, including cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved and broadcast
] as const) {
  nonPublicIPv4.addSubnet(address, prefix, 'ipv4');
}

/** Expands an IPv6 address into its eight 16-bit groups */
function parseIPv6(address: string): number[] | null {
  let text = address.split('%')[0]!;

  // Convert a dotted IPv4 tail (::ffff:127.0.0.1) into two hex groups
  const tail = text.slice(text.lastIndexOf(':') + 1);
  if (tail.includes('.')) {
    if (!net.isIPv4(tail)) return null;
    const [a, b, c, d] = tail.split('.').map(Number) as [number, number, number, number];
    text = `${text.slice(0, -tail.length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const [head = '', rest] = text.split('::');
  const toGroups = (part: string) => (part ? part.split(':').map((g) => parseInt(g, 16)) : []);
  const left = toGroups(head);
  const right = rest === undefined ? [] : toGroups(rest);
  const groups =
    rest === undefined ? left : [...left, ...new Array(Math.max(0, 8 - left.length - right.length)).fill(0), ...right];
  return groups.length === 8 ? groups : null;
}

function isPrivateIPv6(address: string): boolean {
  const g = parseIPv6(address);
  if (!g) return true;

  const embeddedIPv4 = (hi: number, lo: number) =>
    nonPublicIPv4.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, 'ipv4');

  // Addresses that carry an IPv4 address are as private as the address they carry
  const firstFiveZero = g.slice(0, 5).every((x) => x === 0);
  if (firstFiveZero && g[5] === 0xffff) return embeddedIPv4(g[6]!, g[7]!); // ::ffff:0:0/96 (mapped)
  if (firstFiveZero && g[5] === 0) return true; // ::, ::1 and the deprecated ::a.b.c.d form
  if (g[0] === 0x64 && g[1] === 0xff9b) return g[2] !== 0 || embeddedIPv4(g[6]!, g[7]!); // NAT64
  if (g[0] === 0x2002) return embeddedIPv4(g[1]!, g[2]!); // 6to4

  // Only 2000::/3 is public unicast space; Teredo and the documentation range are carved out of it
  if ((g[0]! & 0xe000) !== 0x2000) return true;
  return g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8);
}

/** Whether an IP address is private, loopback, link-local, or otherwise not publicly routable */
export function isPrivateAddress(ip: string): boolean {
  switch (net.isIP(ip.split('%')[0]!)) {
    case 4:
      return nonPublicIPv4.check(ip, 'ipv4');
    case 6:
      return isPrivateIPv6(ip);
    default:
      return false;
  }
}

function bareHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
}

/** Whether a hostname is recognizably private without a DNS lookup */
export function isPrivateHostname(hostname: string): boolean {
  const host = bareHost(hostname);
  return host === 'localhost' || host.endsWith('.localhost') || isPrivateAddress(host);
}

/** Parses a URL, refusing anything that is not http:// or https:// */
export function parseHttpUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BlockedAddressError(`"${url}" is not a valid URL. Include the scheme, for example https://example.com`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BlockedAddressError(`Only http:// and https:// URLs can be scanned, received "${parsed.protocol}//"`);
  }
  return parsed;
}

function lookupAll(hostname: string): Promise<dns.LookupAddress[]> {
  const host = bareHost(hostname);
  // Browsers always resolve *.localhost to loopback, but many system resolvers do not
  return dns.promises.lookup(host.endsWith('.localhost') ? 'localhost' : host, { all: true });
}

/**
 * Decides which addresses a scan may connect to.
 *
 * Private addresses are reachable only when the caller allows them and the target the user entered
 * is itself private, so a public site cannot steer the scanner into the local network.
 */
export class NetworkGuard {
  private readonly privateHosts = new Map<string, Promise<boolean>>();

  private constructor(readonly allowPrivate: boolean) {}

  /** Builds the guard for a target URL. Throws BlockedAddressError when the target itself is refused. */
  static async forTarget(url: string, options: NetworkGuardOptions = {}): Promise<NetworkGuard> {
    const { hostname } = parseHttpUrl(url);

    let targetIsPrivate = isPrivateHostname(hostname);
    if (!targetIsPrivate && !net.isIP(bareHost(hostname))) {
      try {
        targetIsPrivate = (await lookupAll(hostname)).some((a) => isPrivateAddress(a.address));
      } catch {
        // Unresolvable names fail with a clearer error when the connection is attempted
      }
    }

    if (targetIsPrivate && !options.allowPrivateNetwork) {
      throw new BlockedAddressError(PRIVATE_ADDRESS_MESSAGE);
    }
    return new NetworkGuard(targetIsPrivate);
  }

  /** Throws when a hostname is a refused IP literal or localhost name */
  assertHost(hostname: string): void {
    if (!this.allowPrivate && isPrivateHostname(hostname)) {
      throw new BlockedAddressError(PRIVATE_ADDRESS_MESSAGE);
    }
  }

  /** Whether a URL found on a page or in a sitemap may be visited */
  async allowsUrl(url: string): Promise<boolean> {
    try {
      const { hostname } = parseHttpUrl(url);
      this.assertHost(hostname);
      if (this.allowPrivate) return true;
      let isPrivate = this.privateHosts.get(hostname);
      if (!isPrivate) {
        isPrivate = lookupAll(hostname).then(
          (addresses) => addresses.some((a) => isPrivateAddress(a.address)),
          () => false // Unresolvable names cannot be reached either
        );
        this.privateHosts.set(hostname, isPrivate);
      }
      return !(await isPrivate);
    } catch {
      return false;
    }
  }

  /**
   * DNS lookup for node:net and node:http sockets. The address checked here is the address
   * connected to, so a name cannot change its answer between the check and the connection.
   */
  readonly lookup: net.LookupFunction = (hostname, options, callback) => {
    lookupAll(hostname).then(
      (all) => {
        if (!this.allowPrivate && all.some((a) => isPrivateAddress(a.address))) {
          callback(new BlockedAddressError(PRIVATE_ADDRESS_MESSAGE), '', 0);
          return;
        }
        const family = Number(String(options.family ?? 0).replace('IPv', ''));
        const usable = family === 4 || family === 6 ? all.filter((a) => a.family === family) : all;
        if (usable.length === 0) {
          callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }), '', 0);
        } else if (options.all) {
          callback(null, usable);
        } else {
          callback(null, usable[0]!.address, usable[0]!.family);
        }
      },
      (err) => callback(err, '', 0)
    );
  };
}
