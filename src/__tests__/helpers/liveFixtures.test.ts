import { Redis } from '@upstash/redis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildZsetFixture,
  MAX_FIXTURE_TTL_MS,
  SEED_ZSET_SCRIPT,
  seedZsetFixture,
  ZsetFixtureRefusedError,
  type ZsetFixture,
  type ZsetFixtureRefusal,
} from '@/__tests__/helpers/liveFixtures';
import { createUpstashLiveFetch } from '@/__tests__/helpers/liveNetworkGuard';

/**
 * The shared sorted-set fixture (`liveFixtures.ts`), exercised as the live suites use it: the
 * real `@upstash/redis` client → the real network guard → a MOCKED downstream transport. The
 * transport is a `vi.fn`, so nothing here can reach a real host even if a check regressed.
 */

const REST = 'https://sentinel-db.upstash.io';
const TOKEN = 'SENTINEL-UPSTASH-TOKEN-7d2e';
const SCOPE = 'nicode:test:gen0123456789ab';
const OTHER = 'nicode:test:gen0123456789ac';
const MINUTE = `${SCOPE}:quota:chat:global:gen:min`;
const TTL = 3_600_000;
const ENTRY = [{ score: 1, member: 'x' }];

function harness(reply: unknown = [1, TTL]) {
  const forward = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ result: reply })));
  const guard = createUpstashLiveFetch({
    restUrl: REST,
    namespace: 'nicode:test',
    allowedCommands: new Set(['eval', 'evalsha']), // no raw ZADD
    controlScope: () => SCOPE,
    forward,
  });
  vi.stubGlobal(
    'fetch',
    async (input: unknown, init?: RequestInit) => (await guard.send(input, init)).response,
  );
  // The production client's transport options (`redis/client.ts`).
  const redis = new Redis({
    url: REST,
    token: TOKEN,
    retry: false,
    enableAutoPipelining: false,
    enableTelemetry: false,
  });
  const sent = () => forward.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  return { redis, guard, forward, sent };
}

const fixture = (overrides: Partial<ZsetFixture> = {}): ZsetFixture => ({
  scope: SCOPE,
  key: MINUTE,
  entries: ENTRY,
  ttlMs: TTL,
  ...overrides,
});

async function refusalOf(work: () => Promise<unknown>): Promise<ZsetFixtureRefusal | undefined> {
  try {
    await work();
  } catch (error) {
    if (error instanceof ZsetFixtureRefusedError) return error.reason;
    throw error;
  }
  return undefined;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('seedZsetFixture: accepted fixtures', () => {
  it('sends ONE eval with exactly one key (TTL, then score/member pairs); one key recorded', async () => {
    const { redis, guard, forward, sent } = harness([2, TTL]);
    const result = await seedZsetFixture(redis, {
      ...fixture(),
      entries: [
        { score: 10, member: 'a' },
        // A member that looks like a real key is an argument, never a key.
        { score: 20, member: 'nicode:production:control:chat' },
      ],
    });
    expect(result).toEqual({ size: 2, pttlMs: TTL });
    expect(forward).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual([
      [
        'eval',
        SEED_ZSET_SCRIPT,
        1,
        MINUTE,
        String(TTL),
        '10',
        'a',
        '20',
        'nicode:production:control:chat',
      ],
    ]);
    expect([...guard.keys]).toEqual([MINUTE]);
  });

  it.each([
    ['spending ledger (wrong type)', `${SCOPE}:quota:chat:global:spend:day:2026-12-25`],
    ['generation day (wrong type)', `${SCOPE}:quota:chat:global:gen:day:2026-12-25`],
    ['visitor minute log', `${SCOPE}:quota:chat:anon:abc:min`],
  ])('%s in the current scope', async (_l, key) => {
    const { redis, guard, forward } = harness();
    await seedZsetFixture(redis, fixture({ key }));
    expect(forward).toHaveBeenCalledTimes(1);
    expect([...guard.keys]).toEqual([key]);
  });

  it("keeps the chatQuota suite's 300 s fixture TTL", async () => {
    const { redis, sent } = harness([1, 300_000]);
    expect(await seedZsetFixture(redis, fixture({ ttlMs: 300_000 }))).toEqual({
      size: 1,
      pttlMs: 300_000,
    });
    expect(sent()[0][4]).toBe('300000');
  });

  it('accepts an existing shorter TTL (a minute log the production script already PEXPIREd)', async () => {
    const { redis } = harness([3, 59_000]);
    expect(await seedZsetFixture(redis, fixture())).toEqual({ size: 3, pttlMs: 59_000 });
  });
});

describe('seedZsetFixture: refused before sending (nothing forwarded or recorded)', () => {
  it.each<[string, Partial<ZsetFixture>, ZsetFixtureRefusal]>([
    // Scope
    ['the bare test namespace as scope', { scope: 'nicode:test' }, 'invalid-scope'],
    ['a real environment as scope', { scope: 'nicode:production' }, 'invalid-scope'],
    ['a short random suffix', { scope: 'nicode:test:gen0123' }, 'invalid-scope'],
    ['an uppercase suffix', { scope: 'nicode:test:gen0123456789AB' }, 'invalid-scope'],
    ['an empty scope', { scope: '' }, 'invalid-scope'],
    // Key outside the exact scope (the guard alone forwards the first one)
    [
      'an ordinary key of another random scope',
      { key: `${OTHER}:quota:chat:global:gen:min` },
      'key-outside-scope',
    ],
    [
      'a production key',
      { key: 'nicode:production:quota:chat:global:gen:min' },
      'key-outside-scope',
    ],
    [
      'a development key',
      { key: 'nicode:development:quota:chat:global:gen:min' },
      'key-outside-scope',
    ],
    ['a bare test key', { key: 'nicode:test:quota:chat:global:gen:min' }, 'key-outside-scope'],
    ['the scope itself', { key: SCOPE }, 'key-outside-scope'],
    ['the scope prefix only', { key: `${SCOPE}:` }, 'key-outside-scope'],
    [
      'a scope string-prefix sibling',
      { key: `${SCOPE}0:quota:chat:global:gen:min` },
      'key-outside-scope',
    ],
    // Control keys, the current scope's own included (the guard alone forwards that one)
    ["the current scope's own control key", { key: `${SCOPE}:control:chat` }, 'control-key'],
    ['a control-segment near miss', { key: `${SCOPE}:control:other` }, 'control-key'],
    ['a trailing control segment', { key: `${SCOPE}:quota:control` }, 'control-key'],
    // TTL
    ['TTL 0', { ttlMs: 0 }, 'invalid-ttl'],
    ['a negative TTL', { ttlMs: -1 }, 'invalid-ttl'],
    ['a fractional TTL', { ttlMs: 1.5 }, 'invalid-ttl'],
    ['a NaN TTL', { ttlMs: Number.NaN }, 'invalid-ttl'],
    ['an infinite TTL', { ttlMs: Number.POSITIVE_INFINITY }, 'invalid-ttl'],
    ['a TTL above the bound', { ttlMs: MAX_FIXTURE_TTL_MS + 1 }, 'invalid-ttl'],
    // Entries
    ['no entries', { entries: [] }, 'invalid-entries'],
    [
      'too many entries',
      { entries: Array.from({ length: 101 }, (_, i) => ({ score: i, member: `m${i}` })) },
      'invalid-entries',
    ],
    ['a fractional score', { entries: [{ score: 1.5, member: 'x' }] }, 'invalid-entries'],
    ['a NaN score', { entries: [{ score: Number.NaN, member: 'x' }] }, 'invalid-entries'],
    ['an empty member', { entries: [{ score: 1, member: '' }] }, 'invalid-entries'],
  ])('%s', async (_l, overrides, expected) => {
    const { redis, guard, forward } = harness();
    expect(await refusalOf(() => seedZsetFixture(redis, fixture(overrides)))).toBe(expected);
    expect(forward).not.toHaveBeenCalled();
    expect(guard.keys.size).toBe(0);
  });

  it('the upper TTL bound itself is accepted', () => {
    expect(buildZsetFixture(fixture({ ttlMs: MAX_FIXTURE_TTL_MS })).args[0]).toBe('21600000');
  });

  it('why the helper is stricter: the shared guard alone forwards both of these EVALs', async () => {
    // The guard must keep allowing production-script EVALs naming the current control key,
    // and any key inside `nicode:test`; only the fixture helper narrows that.
    for (const key of [`${OTHER}:quota:chat:global:gen:min`, `${SCOPE}:control:chat`]) {
      const { guard, forward } = harness();
      const body = JSON.stringify(['eval', SEED_ZSET_SCRIPT, 1, key, String(TTL), '1', 'x']);
      await guard.send(REST, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}` },
        body,
      });
      expect(forward).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    }
  });
});

describe('seedZsetFixture: the reply must prove a bounded fixture', () => {
  it.each([
    ['no expiry (PTTL −1)', [1, -1], 'fixture: TTL not bounded'],
    ['a missing key (PTTL −2)', [1, -2], 'fixture: TTL not bounded'],
    ['a TTL above the requested one', [1, TTL + 1], 'fixture: TTL not bounded'],
    ['an empty set', [0, TTL], 'fixture: unexpected size'],
    ['a non-integer size', [1.5, TTL], 'fixture: unexpected size'],
    // (A numeric string such as '3600000' is decoded to a number by the client: not testable here.)
    ['a non-numeric TTL', [1, 'none'], 'fixture: unexpected TTL'],
    ['a scalar reply', 1, 'fixture: unexpected reply'],
    ['a short reply', [1], 'fixture: unexpected reply'],
  ])('%s → throws after the one send', async (_l, reply, message) => {
    const { redis, forward } = harness(reply);
    await expect(seedZsetFixture(redis, fixture())).rejects.toThrow(message);
    expect(forward).toHaveBeenCalledTimes(1);
  });
});

describe('SEED_ZSET_SCRIPT', () => {
  const lines = SEED_ZSET_SCRIPT.trim().split('\n');

  it('names only KEYS[1]; ZADDs the pairs, then PEXPIREs ARGV[1] only if the key has no TTL', () => {
    expect(SEED_ZSET_SCRIPT.match(/KEYS\[(\d+)\]/g)?.every((k) => k === 'KEYS[1]')).toBe(true);
    expect(lines[0]).toContain("redis.call('ZADD', KEYS[1], ARGV[i], ARGV[i + 1])");
    expect(lines[1]).toBe(
      "if redis.call('PTTL', KEYS[1]) == -1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end",
    );
    expect(lines[2]).toContain("redis.call('ZCARD', KEYS[1]), redis.call('PTTL', KEYS[1])");
    expect(lines).toHaveLength(3); // nothing between the ZADDs and the expiry
  });
});
