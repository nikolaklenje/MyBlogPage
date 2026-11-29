import { isIPv4, isIPv6 } from 'node:net';
import type { IncomingMessage } from 'node:http';

/**
 * Server-only: resolves the client IP used as the rate-limit subject.
 *
 * Forwarding headers are client-controlled unless a proxy we trust overwrites them. Vercel
 * documents that it overwrites `X-Forwarded-For` (and the identical `x-real-ip`) "to prevent
 * IP spoofing", so on a Vercel deployment `x-real-ip` is trusted. Everywhere else (local dev,
 * any other host) every forwarding header is ignored and the TCP peer address is used.
 */

type ClientRequest = Pick<IncomingMessage, 'headers' | 'socket'>;

type Env = Readonly<Record<string, string | undefined>>;

/**
 * True only on a real Vercel preview/production deployment. `VERCEL=1` alone is not enough:
 * `vercel env pull` writes it into local env files, where headers are attacker-controlled.
 */
export function isTrustedVercelDeployment(env: Env = process.env): boolean {
  return env.VERCEL === '1' && (env.VERCEL_ENV === 'production' || env.VERCEL_ENV === 'preview');
}

/**
 * Returns the canonical rate-limit subject for the request, or `undefined` if no valid IP is
 * available (the caller must then fail closed).
 */
export function resolveRateLimitSubject(
  req: ClientRequest,
  env: Env = process.env,
): string | undefined {
  const raw = isTrustedVercelDeployment(env)
    ? readSingleHeader(req, 'x-real-ip')
    : req.socket.remoteAddress;
  return raw === undefined ? undefined : toRateLimitSubject(raw);
}

function readSingleHeader(req: ClientRequest, name: string): string | undefined {
  const value = req.headers[name];
  // Node joins most duplicate headers with ", ", but a list is never a valid single IP anyway.
  return typeof value === 'string' ? value.trim() : undefined;
}

/**
 * Canonicalizes an IP so every textual form of the same address yields the same subject:
 * - IPv4: returned as-is (Node's `isIPv4` accepts only canonical dotted decimal).
 * - IPv4-mapped IPv6 (`::ffff:1.2.3.4`, `::ffff:0102:0304`, …): the embedded IPv4.
 * - Other IPv6: the /64 prefix, as four lowercase unpadded hextets + `::/64`. A single
 *   subscriber is typically assigned a whole /64, so limiting per address would let one
 *   client rotate through 2^64 identities.
 */
export function toRateLimitSubject(ip: string): string | undefined {
  if (isIPv4(ip)) return ip;

  const withoutZone = ip.split('%', 1)[0]; // fe80::1%eth0 → fe80::1
  if (!isIPv6(withoutZone)) return undefined;

  const hextets = expandIPv6(withoutZone);
  if (!hextets) return undefined;

  if (hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff) {
    const [high, low] = [hextets[6], hextets[7]];
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
  }

  return `${hextets
    .slice(0, 4)
    .map((h) => h.toString(16))
    .join(':')}::/64`;
}

/** Expands a valid IPv6 string (incl. `::` and an embedded IPv4 tail) into 8 numbers. */
function expandIPv6(ip: string): number[] | undefined {
  let text = ip.toLowerCase();

  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!isIPv4(tail)) return undefined;
    const [a, b, c, d] = tail.split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;

  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  const hextets = groups.map((group) => Number.parseInt(group, 16));
  return hextets.length === 8 && hextets.every((h) => Number.isInteger(h) && h >= 0 && h <= 0xffff)
    ? hextets
    : undefined;
}
