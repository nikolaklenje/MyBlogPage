import { describe, expect, it } from 'vitest';
import type { IncomingMessage } from 'node:http';
import {
  isTrustedVercelDeployment,
  resolveRateLimitSubject,
  toRateLimitSubject,
} from '@/library/rateLimit/clientIp';

const VERCEL = { VERCEL: '1', VERCEL_ENV: 'production' } as const;
const LOCAL = { NODE_ENV: 'development' } as const;

function request(headers: IncomingMessage['headers'], remoteAddress?: string) {
  return { headers, socket: { remoteAddress } } as Pick<IncomingMessage, 'headers' | 'socket'>;
}

describe('isTrustedVercelDeployment', () => {
  it.each([
    [{ VERCEL: '1', VERCEL_ENV: 'production' }, true],
    [{ VERCEL: '1', VERCEL_ENV: 'preview' }, true],
    [{ VERCEL: '1', VERCEL_ENV: 'development' }, false], // `vercel env pull` / `vercel dev`
    [{ VERCEL: '1' }, false],
    [{ VERCEL_ENV: 'production' }, false],
    [{}, false],
  ])('%j → %s', (env, expected) => {
    expect(isTrustedVercelDeployment(env)).toBe(expected);
  });
});

describe('resolveRateLimitSubject', () => {
  const spoofed = {
    'x-forwarded-for': '1.1.1.1, 2.2.2.2',
    'x-real-ip': '3.3.3.3',
    'x-vercel-forwarded-for': '4.4.4.4',
    forwarded: 'for=5.5.5.5',
    'cf-connecting-ip': '6.6.6.6',
  };

  it('ignores every forwarding header outside Vercel and uses the TCP peer', () => {
    expect(resolveRateLimitSubject(request(spoofed, '127.0.0.1'), LOCAL)).toBe('127.0.0.1');
    expect(resolveRateLimitSubject(request(spoofed, '::ffff:127.0.0.1'), LOCAL)).toBe('127.0.0.1');
    expect(resolveRateLimitSubject(request({}, '::1'), LOCAL)).toBe('0:0:0:0::/64');
  });

  it('spoofed headers cannot change the subject outside Vercel', () => {
    const subjects = new Set(
      ['9.9.9.9', '10.0.0.1', 'garbage', ''].map((ip) =>
        resolveRateLimitSubject(
          request({ 'x-forwarded-for': ip, 'x-real-ip': ip }, '192.0.2.10'),
          LOCAL,
        ),
      ),
    );
    expect([...subjects]).toEqual(['192.0.2.10']);
  });

  it('on Vercel, uses x-real-ip (which Vercel overwrites) and ignores the rest', () => {
    const headers = { ...spoofed, 'x-real-ip': ' 198.51.100.4 ' };
    expect(resolveRateLimitSubject(request(headers, '10.0.0.1'), VERCEL)).toBe('198.51.100.4');
  });

  it.each([
    ['missing', {}],
    ['not an IP', { 'x-real-ip': 'not-an-ip' }],
    ['a list', { 'x-real-ip': '198.51.100.4, 198.51.100.5' }],
    ['repeated', { 'x-real-ip': ['198.51.100.4', '198.51.100.5'] }],
  ])('on Vercel, returns undefined (fail closed) when x-real-ip is %s', (_label, headers) => {
    expect(
      resolveRateLimitSubject(request(headers as IncomingMessage['headers'], '10.0.0.1'), VERCEL),
    ).toBeUndefined();
  });

  it('returns undefined when the socket address is unavailable', () => {
    expect(resolveRateLimitSubject(request({}, undefined), LOCAL)).toBeUndefined();
  });
});

describe('toRateLimitSubject (canonicalization)', () => {
  it.each([
    ['2001:db8::1'],
    ['2001:DB8::1'],
    ['2001:0db8:0000:0000:0000:0000:0000:0001'],
    ['2001:db8:0:0:0:0:0:1'],
    ['2001:db8::'],
    ['2001:db8:0:0:ffff:ffff:ffff:ffff'], // same /64, different interface ID
    ['2001:db8::0:1.2.3.4'], // embedded-IPv4 notation, same /64
    ['2001:db8::1%eth0'], // zone ID stripped
  ])('%s → 2001:db8:0:0::/64', (ip) => {
    expect(toRateLimitSubject(ip)).toBe('2001:db8:0:0::/64');
  });

  it('distinguishes different /64 networks', () => {
    expect(toRateLimitSubject('2001:db8:0:1::1')).toBe('2001:db8:0:1::/64');
    expect(toRateLimitSubject('2001:db8:0:1::1')).not.toBe(toRateLimitSubject('2001:db8::1'));
  });

  it.each([
    '::ffff:1.2.3.4',
    '::FFFF:1.2.3.4',
    '::ffff:0102:0304',
    '0:0:0:0:0:ffff:102:304',
    '1.2.3.4',
  ])('IPv4 and IPv4-mapped IPv6 %s → 1.2.3.4', (ip) => {
    expect(toRateLimitSubject(ip)).toBe('1.2.3.4');
  });

  it.each([
    '',
    'localhost',
    '1.2.3',
    '256.1.1.1',
    '01.2.3.4',
    '2001:db8:::1',
    '2001:db8::1::2',
    '12345::1',
  ])('rejects %j', (ip) => {
    expect(toRateLimitSubject(ip)).toBeUndefined();
  });
});
