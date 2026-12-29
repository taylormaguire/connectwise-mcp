import net from 'node:net';

/**
 * Parses any valid IPv6 literal (including compressed `::` and IPv4-embedded
 * forms like `::ffff:127.0.0.1` or `::ffff:7f00:1`) into its 8 unsigned 16-bit groups.
 * Returns null if the input is not a valid IPv6 address.
 */
export function parseIpv6Groups(raw: string): number[] | null {
  let clean = raw.trim().replace(/^\[|\]$/g, '').toLowerCase();
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx >= 0) clean = clean.slice(0, zoneIdx);
  if (net.isIP(clean) !== 6) return null;

  // Convert embedded trailing IPv4 dotted-quad (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups
  const lastColon = clean.lastIndexOf(':');
  if (lastColon >= 0 && clean.slice(lastColon + 1).includes('.')) {
    const v4Part = clean.slice(lastColon + 1);
    const octets = v4Part.split('.').map((p) => Number.parseInt(p, 10));
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return null;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(':');
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(Number.parseInt(p, 16));
    }
    return out;
  };

  const left = parseSide(halves[0]!);
  const right = halves.length === 2 ? parseSide(halves[1]!) : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function parseIpv4Octets(raw: string): [number, number, number, number] | null {
  const clean = raw.trim().replace(/^\[|\]$/g, '');
  if (net.isIP(clean) !== 4) return null;
  const parts = clean.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    return null;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function isPrivateOrReservedIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true; // Current network, RFC1918, Loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT RFC6598
  if (a === 169 && b === 254) return true; // Link-local / Cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking RFC2544
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast (224/4) & Reserved/Broadcast (240/4)
  return false;
}

function isLinkLocalIpv4Octets(a: number, b: number): boolean {
  return a === 169 && b === 254;
}

/**
 * Returns true if an IPv4 or IPv6 literal is private, loopback, link-local, CGNAT,
 * multicast, reserved, or an IPv4-mapped/compatible/NAT64/6to4 encoding of a private IPv4
 * (handles Node URL hex normalization such as `[::ffff:7f00:1]` and `[::ffff:a9fe:a9fe]`).
 */
export function isPrivateOrReservedIp(host: string): boolean {
  const v4 = parseIpv4Octets(host);
  if (v4) return isPrivateOrReservedIpv4Octets(v4[0], v4[1], v4[2], v4[3]);

  const g = parseIpv6Groups(host);
  if (!g) return false;

  const isAllZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // Unspecified (::) and Loopback (::1)
  if (isAllZeroPrefix6 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;

  // IPv4-mapped IPv6 (::ffff:0:0/96) — handles both ::ffff:127.0.0.1 and ::ffff:7f00:1
  if (isAllZeroPrefix6 && g[5] === 0xffff) {
    return isPrivateOrReservedIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
  }

  // IPv4-translated (::ffff:0:0:0/96)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return isPrivateOrReservedIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
  }

  // Deprecated IPv4-compatible IPv6 (::/96 with non-zero low 32 bits)
  if (isAllZeroPrefix6 && g[5] === 0 && (g[6] !== 0 || g[7]! > 1)) {
    return isPrivateOrReservedIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
  }

  // NAT64 well-known (64:ff9b::/96) & local-use (64:ff9b:1::/48)
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (g[2] === 0x0001) return true;
    if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isPrivateOrReservedIpv4Octets(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
    }
  }

  // 6to4 (2002::/16) embeds IPv4 in groups 1 and 2
  if (g[0] === 0x2002) {
    return isPrivateOrReservedIpv4Octets(g[1]! >> 8, g[1]! & 0xff, g[2]! >> 8, g[2]! & 0xff);
  }

  // Unique Local Addresses (fc00::/7 -> fc00..fdff)
  if ((g[0]! & 0xfe00) === 0xfc00) return true;
  // Link-Local Unicast (fe80::/10 -> fe80..febf)
  if ((g[0]! & 0xffc0) === 0xfe80) return true;
  // Multicast (ff00::/8)
  if ((g[0]! & 0xff00) === 0xff00) return true;
  // Discard-Only (100::/64)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // Documentation (2001:db8::/32)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

  return false;
}

/**
 * Returns true if a hostname or IP literal targets a cloud instance metadata service (IMDS)
 * or link-local address — including IPv4-mapped/NAT64/6to4 IPv6 encodings of `169.254.0.0/16`,
 * AWS IMDSv2 IPv6 (`fd00:ec2::254`), and `fe80::/10` — while allowing legitimate self-hosted
 * private RFC1918 LAN ConnectWise servers.
 */
export function isCloudMetadataTarget(hostname: string): boolean {
  const clean = hostname.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (
    clean === 'metadata.google.internal' ||
    clean === 'metadata.goog' ||
    clean === 'instance-data' ||
    clean === 'instance-data.ec2.internal'
  ) {
    return true;
  }

  const v4 = parseIpv4Octets(clean);
  if (v4) return isLinkLocalIpv4Octets(v4[0], v4[1]);

  const g = parseIpv6Groups(clean);
  if (!g) return false;

  // AWS EC2 IPv6 IMDS (fd00:ec2::254)
  if (
    g[0] === 0xfd00 &&
    g[1] === 0x0ec2 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 0x0254
  ) {
    return true;
  }
  // Link-local IPv6 (fe80::/10)
  if ((g[0]! & 0xffc0) === 0xfe80) return true;

  const isAllZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // ::ffff:169.254.x.x / ::ffff:a9fe:xxxx (and ::169.254.x.x)
  if (isAllZeroPrefix6 && (g[5] === 0xffff || g[5] === 0)) {
    return isLinkLocalIpv4Octets(g[6]! >> 8, g[6]! & 0xff);
  }
  // NAT64 64:ff9b::169.254.x.x
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isLinkLocalIpv4Octets(g[6]! >> 8, g[6]! & 0xff);
  }
  // 6to4 2002:a9fe:xxxx::
  if (g[0] === 0x2002) {
    return isLinkLocalIpv4Octets(g[1]! >> 8, g[1]! & 0xff);
  }
  return false;
}
