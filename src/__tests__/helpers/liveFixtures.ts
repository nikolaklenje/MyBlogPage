import { isControlKey, isRandomLiveTestScope } from '@/__tests__/helpers/liveNetworkGuard';

/**
 * Bounded sorted-set fixtures for the live Redis suites (PR #82 review). One test-only EVAL
 * adds the entries and sets a safety expiry, so an interrupted run cannot leave a persistent
 * sorted set: there is no second HTTP request to miss. The only remaining window is inside
 * that one script, between its ZADD and its PEXPIRE (a Redis error or interruption there).
 *
 * The shared network guard must keep allowing production-script EVALs that name the current
 * scope's control key, so it cannot refuse a fixture EVAL on that key, nor one on an ordinary
 * key of another random scope. This helper is therefore stricter than the guard, and checks
 * BEFORE anything is sent: a valid current random scope, a key inside exactly that scope, never
 * a control key, exactly one key, at least one integer-scored entry and a positive bounded TTL.
 */

/**
 * ARGV[1] = TTL (ms); then (score, member) pairs. The expiry is set only if the key has none,
 * so a minute log the production script already PEXPIREd keeps its real TTL. Returns
 * `{ ZCARD, PTTL }` so callers can assert the fixture really is bounded.
 */
export const SEED_ZSET_SCRIPT = `
for i = 2, #ARGV - 1, 2 do redis.call('ZADD', KEYS[1], ARGV[i], ARGV[i + 1]) end
if redis.call('PTTL', KEYS[1]) == -1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return { redis.call('ZCARD', KEYS[1]), redis.call('PTTL', KEYS[1]) }
`;

/** Upper bound of a fixture's safety expiry: 6 h, the test control key's TTL. */
export const MAX_FIXTURE_TTL_MS = 21_600_000;
const MAX_FIXTURE_ENTRIES = 100;

export type ZsetFixtureEntry = { score: number; member: string };

export type ZsetFixture = {
  /** The test's current random scope (`nicode:test:<label><12 hex>`). */
  scope: string;
  key: string;
  entries: readonly ZsetFixtureEntry[];
  ttlMs: number;
};

export type ZsetFixtureRefusal =
  | 'invalid-scope'
  | 'key-outside-scope'
  | 'control-key'
  | 'invalid-ttl'
  | 'invalid-entries';

export class ZsetFixtureRefusedError extends Error {
  constructor(readonly reason: ZsetFixtureRefusal) {
    super(`sorted-set fixture refused: ${reason}`);
    this.name = 'ZsetFixtureRefusedError';
  }
}

/** The EVAL a fixture sends, or a refusal. Pure: unit-tested without any transport. */
export function buildZsetFixture(fixture: ZsetFixture): {
  script: string;
  keys: [string];
  args: string[];
} {
  const { scope, key, entries, ttlMs } = fixture;
  if (!isRandomLiveTestScope(scope)) throw new ZsetFixtureRefusedError('invalid-scope');
  const prefix = `${scope}:`;
  if (!key.startsWith(prefix) || key.length === prefix.length) {
    throw new ZsetFixtureRefusedError('key-outside-scope');
  }
  if (isControlKey(key)) throw new ZsetFixtureRefusedError('control-key');
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_FIXTURE_TTL_MS) {
    throw new ZsetFixtureRefusedError('invalid-ttl');
  }
  const validEntries =
    entries.length > 0 &&
    entries.length <= MAX_FIXTURE_ENTRIES &&
    entries.every(
      ({ score, member }) =>
        Number.isSafeInteger(score) && typeof member === 'string' && member.length > 0,
    );
  if (!validEntries) throw new ZsetFixtureRefusedError('invalid-entries');
  return {
    script: SEED_ZSET_SCRIPT,
    keys: [key],
    args: [String(ttlMs), ...entries.flatMap(({ score, member }) => [String(score), member])],
  };
}

/** The one client method a fixture needs (the `@upstash/redis` client satisfies it). */
export type FixtureRedis = {
  eval: (script: string, keys: string[], args: string[]) => Promise<unknown>;
};

/**
 * Validates, then seeds the fixture in ONE guarded EVAL. Throws (without sending anything) for
 * a refused fixture, and afterwards for a reply that is not `[size ≥ 1, 0 < PTTL ≤ ttlMs]`.
 */
export async function seedZsetFixture(
  redis: FixtureRedis,
  fixture: ZsetFixture,
): Promise<{ size: number; pttlMs: number }> {
  const { script, keys, args } = buildZsetFixture(fixture);
  const reply = await redis.eval(script, keys, args);
  if (!Array.isArray(reply) || reply.length !== 2) throw new Error('fixture: unexpected reply');
  const [size, pttlMs] = reply as unknown[];
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1) {
    throw new Error('fixture: unexpected size');
  }
  if (typeof pttlMs !== 'number' || !Number.isSafeInteger(pttlMs)) {
    throw new Error('fixture: unexpected TTL');
  }
  if (pttlMs <= 0 || pttlMs > fixture.ttlMs) throw new Error('fixture: TTL not bounded');
  return { size, pttlMs };
}
