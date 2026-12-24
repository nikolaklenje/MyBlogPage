import { Redis } from '@upstash/redis';
import { describe, expect, it, vi } from 'vitest';
import {
  checkControlKeyCommand,
  checkScriptOperation,
  classifyLiveDestination,
  isControlKey,
  createLiveTestScope,
  createUpstashLiveFetch,
  LiveNetworkRefusedError,
  TEST_CONTROL_KEY_TTL_SECONDS,
  testControlKey,
  validateUpstashCommand,
  type LiveNetworkRefusal,
} from '@/__tests__/helpers/liveNetworkGuard';
import { installFakeUpstash, noScriptResponse } from '@/__tests__/helpers/fakeUpstash';
import { SEED_ZSET_SCRIPT } from '@/__tests__/helpers/liveFixtures';
import type { QuotaSubject } from '@/library/rateLimit/chatQuota';

// The live suites mock the key namespace the same way; here it selects a scope per check.
const namespace = vi.hoisted(() => ({ current: 'nicode:test' }));
vi.mock('@/library/rateLimit/keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/library/rateLimit/keys')>();
  return { ...actual, getKeyNamespace: () => namespace.current };
});

// Network-free: `forward` is a fake, so nothing here can reach a real host.
const TOKEN = 'SENTINEL-UPSTASH-TOKEN-7d2e';
const REST = 'https://sentinel-db.upstash.io';
const LOCAL = 'http://127.0.0.1:49152';
const ORIGINS = { upstashRestUrl: REST, localBaseUrl: LOCAL };
const NS = 'nicode:test';
const ALLOWED = new Set(['evalsha', 'eval', 'time', 'get', 'zcard', 'del', 'exists']);

const command = (body: unknown, extra: RequestInit = {}): RequestInit => ({
  method: 'POST',
  headers: { authorization: `Bearer ${TOKEN}` },
  body: typeof body === 'string' ? body : JSON.stringify(body),
  ...extra,
});

function setup(restUrl = REST) {
  const forward = vi.fn<typeof fetch>(async () => new Response('{"result":1}'));
  return {
    forward,
    ...createUpstashLiveFetch({ restUrl, namespace: NS, allowedCommands: ALLOWED, forward }),
  };
}

async function refusal(work: () => unknown): Promise<LiveNetworkRefusal | undefined> {
  let error: unknown;
  try {
    await work();
  } catch (caught) {
    error = caught;
  }
  expect(error instanceof LiveNetworkRefusedError, 'refused with LiveNetworkRefusedError').toBe(
    true,
  );
  const message = (error as Error).message;
  // Booleans only: a failure here must not print the token or URL.
  expect(message.includes(TOKEN), 'refusal must not contain the token').toBe(false);
  expect(message.includes('http'), 'refusal must not contain a URL').toBe(false);
  expect(message.includes(NS), 'refusal must not contain a key').toBe(false);
  return (error as LiveNetworkRefusedError).refusal;
}

describe('classifyLiveDestination', () => {
  it('classifies by exact origin', () => {
    const gemini =
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:countTokens';
    expect(classifyLiveDestination(gemini, ORIGINS)).toBe('gemini');
    expect(classifyLiveDestination(new URL(gemini), ORIGINS)).toBe('gemini');
    expect(classifyLiveDestination(REST, ORIGINS)).toBe('upstash');
    expect(classifyLiveDestination(`${REST}:443`, ORIGINS)).toBe('upstash'); // default port
    expect(classifyLiveDestination(`${LOCAL}/api/chat`, ORIGINS)).toBe('local');
  });

  it.each([
    ['an Upstash look-alike host', 'https://sentinel-db.upstash.io.attacker.example'],
    ['an Upstash host as a path prefix', 'https://attacker.example/sentinel-db.upstash.io'],
    ['an Upstash subdomain', 'https://x.sentinel-db.upstash.io'],
    ['an Upstash suffix host', 'https://evilsentinel-db.upstash.io'],
    ['Upstash over plain HTTP', 'http://sentinel-db.upstash.io'],
    ['Upstash on another port', 'https://sentinel-db.upstash.io:8443'],
    ['Upstash with user info', 'https://user:pass@sentinel-db.upstash.io'],
    ['Upstash with a user name only', 'https://user@sentinel-db.upstash.io'],
    ['Upstash with a fragment', `${REST}#x`],
    [
      'a Gemini look-alike host',
      'https://generativelanguage.googleapis.com.attacker.example/v1beta',
    ],
    ['Gemini over plain HTTP', 'http://generativelanguage.googleapis.com/v1beta'],
    ['another local port', 'http://127.0.0.1:49153/api/chat'],
    ['localhost instead of 127.0.0.1', 'http://localhost:49152/api/chat'],
    ['an unrelated host', 'https://example.com/'],
  ])('refuses %s', async (_, url) => {
    expect(await refusal(() => classifyLiveDestination(url, ORIGINS))).toBe(
      'unexpected-destination',
    );
  });

  it('allows only /api/chat on the local test server', async () => {
    for (const path of ['/', '/api/other', '/api/chat/', '/api/chat?x=1']) {
      expect(await refusal(() => classifyLiveDestination(`${LOCAL}${path}`, ORIGINS))).toBe(
        'unexpected-endpoint',
      );
    }
  });

  it('refuses Request objects and other inputs rather than converting them', async () => {
    const request = new Request(REST, command(['get', `${NS}:k`]));
    expect(await refusal(() => classifyLiveDestination(request, ORIGINS))).toBe(
      'unsupported-input',
    );
    expect(await refusal(() => classifyLiveDestination({ href: REST }, ORIGINS))).toBe(
      'unsupported-input',
    );
    expect(await refusal(() => classifyLiveDestination('not a url', ORIGINS))).toBe('invalid-url');
  });
});

describe('createUpstashLiveFetch', () => {
  it('forwards an allowed command to the exact base URL with redirects disabled', async () => {
    const { send, forward, keys } = setup();
    const init = command(['evalsha', 'sha', '2', `${NS}:a`, '', 'arg']);
    const { command: sent } = await send(REST, { ...init, redirect: 'follow' });
    await send(REST, command(['time']));

    expect(forward).toHaveBeenCalledTimes(2);
    expect(forward.mock.calls[0][0]).toBe(`${REST}/`);
    expect(forward.mock.calls[0][1]).toEqual({ ...init, redirect: 'error' }); // 'follow' replaced
    expect(forward.mock.calls[1][1]?.redirect).toBe('error');
    expect(sent).toEqual({ name: 'evalsha', keys: [`${NS}:a`] });
    expect([...keys]).toEqual([`${NS}:a`]);
  });

  it('uses the base URL path exactly when the REST URL has one', async () => {
    const { send, forward } = setup('https://sentinel-db.upstash.io/v2/');
    await send('https://sentinel-db.upstash.io/v2', command(['get', `${NS}:k`]));
    expect(forward).toHaveBeenCalledTimes(1);
    expect(
      await refusal(() => send('https://sentinel-db.upstash.io/', command(['get', `${NS}:k`]))),
    ).toBe('unexpected-endpoint');
  });

  it.each([
    ['the pipeline endpoint', `${REST}/pipeline`],
    ['the transaction endpoint', `${REST}/multi-exec`],
    ['a path-style command', `${REST}/get/${NS}:k`],
    ['a subscribe endpoint', `${REST}/subscribe/x`],
    ['a query', `${REST}/?_token=${TOKEN}`],
    ['an empty query marker followed by a path', `${REST}/x?`],
  ])('refuses %s', async (_, url) => {
    const { send, forward } = setup();
    expect(await refusal(() => send(url, command(['get', `${NS}:k`])))).toBe('unexpected-endpoint');
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a look-alike host',
      'https://sentinel-db.upstash.io.attacker.example',
      'unexpected-destination',
    ],
    ['plain HTTP', 'http://sentinel-db.upstash.io', 'unexpected-destination'],
    ['user info', 'https://u:p@sentinel-db.upstash.io', 'unexpected-destination'],
    ['a Request object', new Request(REST, command(['get', `${NS}:k`])), 'unsupported-input'],
    ['an invalid URL', 'not a url', 'invalid-url'],
  ])('refuses %s', async (_, input, expected) => {
    const { send, forward } = setup();
    expect(await refusal(() => send(input, command(['get', `${NS}:k`])))).toBe(expected);
    expect(forward).not.toHaveBeenCalled();
  });

  it.each<[string, RequestInit | undefined, LiveNetworkRefusal]>([
    ['no init', undefined, 'unexpected-method'],
    ['GET', command(['get', `${NS}:k`], { method: 'GET' }), 'unexpected-method'],
    ['a non-string body', { method: 'POST', body: new Uint8Array([91, 93]) }, 'invalid-command'],
    ['invalid JSON', command('["get",'), 'invalid-command'],
    ['a JSON object', command({ cmd: 'get' }), 'invalid-command'],
    ['an empty array', command([]), 'invalid-command'],
    ['a non-string command name', command([1, `${NS}:k`]), 'invalid-command'],
    ['a disallowed command', command(['flushdb']), 'command-not-allowed'],
    ['FLUSHALL in upper case', command(['FLUSHALL']), 'command-not-allowed'],
    ['KEYS', command(['keys', `${NS}:*`]), 'command-not-allowed'],
    ['SET', command(['set', `${NS}:k`, '1']), 'command-not-allowed'],
    [
      'a key outside the namespace',
      command(['get', 'nicode:development:k']),
      'key-outside-namespace',
    ],
    ['a namespace look-alike key', command(['get', `${NS}x:k`]), 'key-outside-namespace'],
    ['DEL with one key outside', command(['del', `${NS}:a`, 'other:b']), 'key-outside-namespace'],
    ['a command with no key', command(['get']), 'invalid-command'],
    [
      'EVALSHA with an invalid key count',
      command(['evalsha', 'sha', 'x', `${NS}:a`]),
      'invalid-command',
    ],
    [
      'EVALSHA declaring more keys than sent',
      command(['evalsha', 'sha', '3', `${NS}:a`]),
      'invalid-command',
    ],
    [
      'EVALSHA with a key outside',
      command(['evalsha', 'sha', '1', 'prod:k']),
      'key-outside-namespace',
    ],
    ['EVALSHA with no keys', command(['evalsha', 'sha', '0']), 'invalid-command'],
  ])('refuses %s without forwarding or recording keys', async (_, init, expected) => {
    const { send, forward, keys } = setup();
    expect(await refusal(() => send(REST, init))).toBe(expected);
    expect(forward).not.toHaveBeenCalled();
    expect(keys.size).toBe(0);
  });

  it('rejects a REST URL that is not plain https at creation', () => {
    for (const url of ['http://sentinel-db.upstash.io', `${REST}?x=1`, `${REST}#x`]) {
      expect(() => setup(url)).toThrow('must be a plain https:// URL');
    }
  });
});

describe('createLiveTestScope: separate executions never share global quota keys', () => {
  /** The application-wide quota keys the route would use under `scope` (production code). */
  async function globalKeys(scope: string) {
    namespace.current = scope;
    vi.resetModules();
    const { getGlobalCountKeyBase } = await import('@/library/rateLimit/chatAdmission');
    const { getGlobalGenerationKeyBase, getGlobalSpendKeyBase, minuteKey, dayKey } =
      await import('@/library/rateLimit/chatQuota');
    return [
      ...[getGlobalCountKeyBase(), getGlobalGenerationKeyBase()].flatMap((base) => [
        minuteKey(base),
        dayKey(base, 20_000),
      ]),
      dayKey(getGlobalSpendKeyBase(), 20_000), // the spending ledger (Task 3.6.3)
    ];
  }

  const guardFor = (scope: string) => {
    const forward = vi.fn<typeof fetch>(async () => new Response('{"result":1}'));
    return {
      forward,
      ...createUpstashLiveFetch({
        restUrl: REST,
        namespace: scope,
        allowedCommands: ALLOWED,
        forward,
      }),
    };
  };

  it('creates distinct scopes inside nicode:test:, none a prefix of another', () => {
    const scopes = Array.from({ length: 50 }, () => createLiveTestScope('gem'));
    expect(new Set(scopes).size).toBe(50);
    for (const scope of scopes) {
      expect(scope).toMatch(/^nicode:test:gem[0-9a-f]{12}$/);
      for (const other of scopes) {
        if (other !== scope) expect(other.startsWith(`${scope}:`)).toBe(false);
      }
    }
    expect(() => createLiveTestScope('Bad-Label')).toThrow();
  });

  it('gives two executions disjoint global counting and generation keys', async () => {
    const a = await globalKeys(createLiveTestScope('gem'));
    const b = await globalKeys(createLiveTestScope('gem'));
    expect(a.some((key) => key.includes(':quota:chat:global:count:'))).toBe(true);
    expect(a.some((key) => key.includes(':quota:chat:global:gen:'))).toBe(true);
    expect(a.some((key) => key.includes(':quota:chat:global:spend:'))).toBe(true);
    expect(a.filter((key) => b.includes(key))).toEqual([]);
  });

  it("refuses (never forwards) a script, read or DEL on another execution's global keys", async () => {
    const scopeA = createLiveTestScope('gem');
    const scopeB = createLiveTestScope('gem');
    const [keysA, keysB] = [await globalKeys(scopeA), await globalKeys(scopeB)];
    const guardA = guardFor(scopeA);

    for (const body of [
      ['evalsha', 'sha', 4, ...keysB],
      ['get', keysB[1]],
      ['del', ...keysB],
      ['del', keysA[0], keysB[0]], // one foreign key is enough to refuse the whole command
    ]) {
      expect(await refusal(() => guardA.send(REST, command(body)))).toBe('key-outside-namespace');
    }
    expect(guardA.forward).not.toHaveBeenCalled();

    // Its own keys pass, and only they are recorded for exact cleanup.
    await guardA.send(REST, command(['del', ...keysA]));
    expect([...guardA.keys].sort()).toEqual([...keysA].sort());
    expect([...guardA.keys].some((key) => key.startsWith(`${scopeB}:`))).toBe(false);
  });

  it('refuses keys in the general test namespace outside the scope', async () => {
    const guard = guardFor(createLiveTestScope('gem'));
    expect(
      await refusal(() =>
        guard.send(REST, command(['get', 'nicode:test:quota:chat:global:gen:min'])),
      ),
    ).toBe('key-outside-namespace');
  });
});

describe('checkScriptOperation: one quota stage = one EVALSHA (+ one EVAL after NOSCRIPT)', () => {
  it.each([
    ['warm script cache', ['evalsha'], true, 'ok'],
    ['cold script cache (NOSCRIPT → EVAL)', ['evalsha', 'eval'], true, 'ok'],
    ['stage not reached', [], false, 'ok'],
    ['missing operation', [], true, 'missing'],
    ['a call from a stage that must not run', ['evalsha'], false, 'not-expected'],
    ['a fallback from a stage that must not run', ['eval'], false, 'not-expected'],
    ['a duplicate operation', ['evalsha', 'evalsha'], true, 'duplicate-evalsha'],
    ['a duplicate after a fallback', ['evalsha', 'eval', 'evalsha'], true, 'duplicate-evalsha'],
    ['two fallbacks', ['evalsha', 'eval', 'eval'], true, 'too-many-eval'],
    ['EVAL without EVALSHA', ['eval'], true, 'eval-without-evalsha'],
    ['EVAL before EVALSHA', ['eval', 'evalsha'], true, 'eval-without-evalsha'],
    ['an unexpected command', ['evalsha', 'get'], true, 'unexpected-command'],
  ] as const)('%s → %s', (_label, commands, reached, verdict) => {
    expect(checkScriptOperation(commands, reached)).toBe(verdict);
  });

  it('accepts the real SDK sequences for a cold then warm cache (fake Upstash, no shared cache)', async () => {
    namespace.current = 'nicode:test';
    const fake = installFakeUpstash();
    fake.setChatSwitch(namespace.current, 'enabled'); // the fake starts with a missing switch
    let cold = true;
    fake.admissionScript = (cmd, signal) => {
      if (cold && cmd[0] === 'evalsha') {
        cold = false;
        return noScriptResponse(); // as if Redis had never seen the script
      }
      return fake.admissionModel(cmd, signal);
    };
    vi.resetModules();
    const { admitTokenCount } = await import('@/library/rateLimit/chatAdmission');
    const subject: QuotaSubject = { tier: 'anonymous', ipSubject: '203.0.113.9' };

    expect((await admitTokenCount(subject)).outcome).toBe('admitted');
    const first = fake.commands.map((c) => String(c[0]));
    expect(first).toEqual(['evalsha', 'eval']);
    expect(checkScriptOperation(first, true)).toBe('ok');

    expect((await admitTokenCount(subject)).outcome).toBe('admitted');
    const second = fake.commands.slice(first.length).map((c) => String(c[0]));
    expect(second).toEqual(['evalsha']);
    expect(checkScriptOperation(second, true)).toBe('ok');
  });
});

describe('createUpstashLiveFetch: ZCOUNT (active minute-log entries)', () => {
  const withZcount = (scope: string) => {
    const forward = vi.fn<typeof fetch>(async () => new Response('{"result":1}'));
    const allowed = new Set([...ALLOWED].filter((c) => c !== 'zcard').concat('zcount'));
    return {
      forward,
      ...createUpstashLiveFetch({
        restUrl: REST,
        namespace: scope,
        allowedCommands: allowed,
        forward,
      }),
    };
  };

  it('forwards ZCOUNT on an in-scope key and records only the key, never the bounds', async () => {
    const scope = createLiveTestScope('gem');
    const guard = withZcount(scope);
    const key = `${scope}:quota:chat:global:gen:min`;
    await guard.send(REST, command(['zcount', key, '(5000', '+inf']));
    expect(guard.forward).toHaveBeenCalledTimes(1);
    expect([...guard.keys]).toEqual([key]);
  });

  it("refuses ZCOUNT on another scope's key", async () => {
    const guard = withZcount(createLiveTestScope('gem'));
    const foreign = `${createLiveTestScope('gem')}:quota:chat:global:count:min`;
    expect(await refusal(() => guard.send(REST, command(['zcount', foreign, '(0', '+inf'])))).toBe(
      'key-outside-namespace',
    );
    expect(guard.forward).not.toHaveBeenCalled();
  });

  it('refuses ZCOUNT where it is not allowlisted, and ZCARD where only ZCOUNT is', async () => {
    const plain = setup();
    expect(
      await refusal(() => plain.send(REST, command(['zcount', `${NS}:k`, '(0', '+inf']))),
    ).toBe('command-not-allowed');
    const scope = createLiveTestScope('gem');
    const guard = withZcount(scope);
    expect(await refusal(() => guard.send(REST, command(['zcard', `${scope}:k`])))).toBe(
      'command-not-allowed',
    );
  });
});

describe('emergency-switch control keys (Task 3.6.2): only the current random scope, with an expiry', () => {
  const SCOPE = 'nicode:test:adm0123456789ab';
  const OTHER_SCOPE = 'nicode:test:adm0123456789ac';
  const KEY = `${SCOPE}:control:chat`;
  const WIDE = new Set([...ALLOWED, 'set', 'zadd', 'expire', 'persist', 'getex', 'ttl', 'pttl']);

  function guarded(controlScope?: () => string | undefined) {
    const forward = vi.fn<typeof fetch>(async () => new Response('{"result":"OK"}'));
    const guard = createUpstashLiveFetch({
      restUrl: REST,
      namespace: NS,
      allowedCommands: WIDE,
      forward,
      ...(controlScope && { controlScope }),
    });
    return { forward, send: (body: unknown) => guard.send(REST, command(body)), guard };
  }

  it('testControlKey accepts only a random test scope', () => {
    expect(testControlKey(SCOPE)).toBe(KEY);
    expect(testControlKey(createLiveTestScope('gem'))).toMatch(
      /^nicode:test:gem[0-9a-f]{12}:control:chat$/,
    );
    for (const scope of [
      'nicode:test',
      'nicode:test:',
      'nicode:production',
      'nicode:preview',
      'nicode:development',
      'nicode:test:adm',
      'nicode:test:adm0123456789a', // 11 hex
      'nicode:test:ADM0123456789ab',
      'nicode:test:adm0123456789ab:x',
      'nicode:production:adm0123456789ab',
    ]) {
      expect(() => testControlKey(scope), scope).toThrow('not a random live-test scope');
    }
  });

  it('forwards a SET of the current scope with a bounded expiry (EX or PX)', async () => {
    const { send, forward, guard } = guarded(() => SCOPE);
    await send(['set', KEY, 'enabled', 'EX', TEST_CONTROL_KEY_TTL_SECONDS]);
    await send(['set', KEY, 'disabled', 'px', TEST_CONTROL_KEY_TTL_SECONDS * 1000]);
    await send(['get', KEY]);
    await send(['del', KEY]);
    expect(forward).toHaveBeenCalledTimes(4);
    expect([...guard.keys]).toEqual([KEY]); // recorded for exact cleanup
  });

  it.each([
    ['no expiry', ['set', KEY, 'enabled']],
    ['KEEPTTL', ['set', KEY, 'enabled', 'KEEPTTL']],
    [
      'an expiry above the test TTL',
      ['set', KEY, 'enabled', 'EX', TEST_CONTROL_KEY_TTL_SECONDS + 1],
    ],
    [
      'a PX above the test TTL',
      ['set', KEY, 'enabled', 'PX', TEST_CONTROL_KEY_TTL_SECONDS * 1000 + 1],
    ],
    ['a zero expiry', ['set', KEY, 'enabled', 'EX', 0]],
    ['a fractional expiry', ['set', KEY, 'enabled', 'EX', 1.5]],
    ['two expiries', ['set', KEY, 'enabled', 'EX', 60, 'PX', 60_000]],
    ['an EX without a value', ['set', KEY, 'enabled', 'EX']],
  ])('refuses a control-key SET with %s, before forwarding', async (_l, body) => {
    const { send, forward } = guarded(() => SCOPE);
    expect(await refusal(() => send(body))).toBe('control-key-without-expiry');
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([
    ['production', 'nicode:production:control:chat', 'key-outside-namespace'],
    ['preview', 'nicode:preview:control:chat', 'key-outside-namespace'],
    ['development', 'nicode:development:control:chat', 'key-outside-namespace'],
    ['the bare test environment', 'nicode:test:control:chat', 'control-key-outside-scope'],
    ["another execution's scope", `${OTHER_SCOPE}:control:chat`, 'control-key-outside-scope'],
    ['a near-miss key in scope', `${SCOPE}:control`, 'control-key-outside-scope'],
    ['a variant name in scope', `${SCOPE}:control:chat2`, 'control-key-outside-scope'],
  ] as const)(
    'refuses writing the %s switch (%s), before forwarding',
    async (_l, key, expected) => {
      const { send, forward } = guarded(() => SCOPE);
      expect(await refusal(() => send(['set', key, 'enabled', 'EX', 60]))).toBe(expected);
      expect(await refusal(() => send(['del', key]))).toBe(expected);
      expect(forward).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['without a control scope', undefined],
    ['when no scope is current', () => undefined],
    ['when the current scope is the bare test namespace', () => 'nicode:test'],
    ['when the current scope is malformed', () => 'nicode:test:x'],
  ])('refuses even the exact key %s', async (_l, controlScope) => {
    const { send, forward } = guarded(controlScope);
    expect(await refusal(() => send(['set', KEY, 'enabled', 'EX', 60]))).toBe(
      'control-key-outside-scope',
    );
    expect(await refusal(() => send(['get', KEY]))).toBe('control-key-outside-scope');
    expect(forward).not.toHaveBeenCalled();
  });

  it("follows the current scope per command: a previous test's key is refused", async () => {
    let current = SCOPE;
    const { send, forward } = guarded(() => current);
    await send(['set', KEY, 'enabled', 'EX', 60]);
    current = OTHER_SCOPE;
    expect(await refusal(() => send(['set', KEY, 'disabled', 'EX', 60]))).toBe(
      'control-key-outside-scope',
    );
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it.each(['zadd', 'expire', 'persist', 'getex'])(
    'refuses %s on a control key (only SET carries an atomic expiry)',
    async (name) => {
      const { send, forward } = guarded(() => SCOPE);
      const body = name === 'zadd' ? [name, KEY, 1, 'x'] : [name, KEY, 60];
      expect(await refusal(() => send(body))).toBe('control-key-command-not-allowed');
      expect(forward).not.toHaveBeenCalled();
    },
  );

  it('forwards the quota scripts with the current scope as KEYS[9], and refuses another scope', async () => {
    const { send, forward } = guarded(() => SCOPE);
    const quotaKeys = Array.from({ length: 8 }, (_, i) => `${SCOPE}:quota:chat:k${i}`);
    await send(['evalsha', 'sha', 9, ...quotaKeys, KEY, 'arg']);
    expect(forward).toHaveBeenCalledTimes(1);
    expect(
      await refusal(() =>
        send(['evalsha', 'sha', 9, ...quotaKeys, `${OTHER_SCOPE}:control:chat`, 'arg']),
      ),
    ).toBe('control-key-outside-scope');
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('isControlKey covers the switch and near-miss names, not quota keys', () => {
    expect(isControlKey(KEY)).toBe(true);
    expect(isControlKey('nicode:production:control:chat')).toBe(true);
    expect(isControlKey(`${SCOPE}:control`)).toBe(true);
    expect(isControlKey(`${SCOPE}:quota:chat:global:gen:min`)).toBe(false);
    expect(isControlKey(`${SCOPE}:controls:chat`)).toBe(false);
  });

  it('checkControlKeyCommand ignores commands without a control key', () => {
    expect(
      checkControlKeyCommand('zadd', ['zadd', `${SCOPE}:quota:x`], [`${SCOPE}:quota:x`], undefined),
    ).toBeUndefined();
  });
});

describe('every key of a command is validated (PR #81 review: multi-key commands)', () => {
  const SCOPE = 'nicode:test:q0123456789ab';
  const OWN_CONTROL = `${SCOPE}:control:chat`;
  const OWN_QUOTA = `${SCOPE}:quota:chat:anon:x:min`;
  const OWN_DAY = `${SCOPE}:quota:chat:anon:x:day:2026-12-23`;
  const RULES = {
    namespace: NS,
    allowedCommands: new Set([...ALLOWED, 'set', 'zadd', 'ttl', 'pttl']),
    controlScope: () => SCOPE,
  };
  const FOREIGN = [
    ['production switch', 'nicode:production:control:chat', 'key-outside-namespace'],
    ['preview switch', 'nicode:preview:control:chat', 'key-outside-namespace'],
    ['development switch', 'nicode:development:control:chat', 'key-outside-namespace'],
    ['bare test switch', 'nicode:test:control:chat', 'control-key-outside-scope'],
    [
      "another execution's switch",
      'nicode:test:q0123456789ac:control:chat',
      'control-key-outside-scope',
    ],
  ] as const;

  /** A guard whose downstream is a mock: even a guard regression could not reach a network. */
  function mocked() {
    const forward = vi.fn<typeof fetch>(async () => new Response('{"result":1}'));
    const guard = createUpstashLiveFetch({ restUrl: REST, forward, ...RULES });
    return { forward, guard, send: (body: unknown) => guard.send(REST, command(body)) };
  }

  const positions = (foreign: string) =>
    [
      ['first', [foreign, OWN_QUOTA, OWN_CONTROL]],
      ['middle', [OWN_QUOTA, foreign, OWN_CONTROL]],
      ['last', [OWN_QUOTA, OWN_CONTROL, foreign]],
    ] as const;

  describe.each(FOREIGN)('%s', (_label, foreign, expected) => {
    it.each(['del', 'exists'])(
      'multi-key %s: refused in first, middle and last position; nothing forwarded or recorded',
      async (name) => {
        const { send, forward, guard } = mocked();
        for (const [, keys] of positions(foreign)) {
          expect(await refusal(() => send([name, ...keys]))).toBe(expected);
        }
        expect(forward).not.toHaveBeenCalled();
        expect(guard.keys.size).toBe(0); // not even the valid keys of a refused command
      },
    );

    it.each(['evalsha', 'eval'])(
      '%s: refused wherever it sits among the declared keys; nothing forwarded or recorded',
      async (name) => {
        const { send, forward, guard } = mocked();
        const own = Array.from({ length: 9 }, (_, i) => `${SCOPE}:quota:chat:k${i}`);
        for (const index of [0, 4, 8]) {
          const keys = own.map((key, i) => (i === index ? foreign : key));
          expect(await refusal(() => send([name, 'sha', 9, ...keys, 'arg']))).toBe(expected);
        }
        expect(forward).not.toHaveBeenCalled();
        expect(guard.keys.size).toBe(0);
      },
    );
  });

  it('the same keys, all in scope, are forwarded and recorded exactly', async () => {
    const { send, forward, guard } = mocked();
    await send(['del', OWN_QUOTA, OWN_DAY, OWN_CONTROL]);
    await send(['exists', OWN_QUOTA, OWN_DAY]);
    expect(forward).toHaveBeenCalledTimes(2);
    expect([...guard.keys].sort()).toEqual([OWN_CONTROL, OWN_DAY, OWN_QUOTA].sort());
  });

  it('EVAL arguments after the declared keys are not keys (the declared count decides)', () => {
    const keys = Array.from({ length: 9 }, (_, i) => `${SCOPE}:quota:chat:k${i}`);
    expect(
      validateUpstashCommand(
        JSON.stringify(['evalsha', 'sha', 9, ...keys, 'nicode:production:control:chat']),
        RULES,
      ),
    ).toEqual({ name: 'evalsha', keys });
  });

  it.each([
    ['a count above the array', ['evalsha', 'sha', 10, OWN_QUOTA]],
    ['a negative count', ['evalsha', 'sha', -1, OWN_QUOTA]],
    ['a fractional count', ['evalsha', 'sha', 1.5, OWN_QUOTA]],
    ['a non-numeric count', ['eval', 'return 1', 'x', OWN_QUOTA]],
    ['no keys at all', ['eval', 'return 1', 0]],
    ['DEL without keys', ['del']],
  ])('refuses %s (invalid-command)', async (_l, body) => {
    const { send, forward, guard } = mocked();
    expect(await refusal(() => send(body))).toBe('invalid-command');
    expect(forward).not.toHaveBeenCalled();
    expect(guard.keys.size).toBe(0);
  });

  it.each([
    ['non-JSON', 'not json'],
    ['a JSON object', { 0: 'get', 1: OWN_QUOTA }],
    ['an empty array', []],
    ['a non-string command name', [42, OWN_QUOTA]],
  ])('refuses a malformed payload: %s', async (_l, body) => {
    const { send, forward } = mocked();
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    expect(await refusal(() => send(raw))).toBe('invalid-command');
    expect(forward).not.toHaveBeenCalled();
  });

  it('refuses a missing body', () => {
    expect(() => validateUpstashCommand(undefined, RULES)).toThrow(LiveNetworkRefusedError);
  });

  it.each(['flushall', 'flushdb', 'scan', 'keys', 'mset', 'unlink', 'rename', 'copy'])(
    'refuses the unexpected command %s',
    async (name) => {
      const { send, forward } = mocked();
      expect(await refusal(() => send([name, OWN_QUOTA, OWN_DAY]))).toBe('command-not-allowed');
      expect(forward).not.toHaveBeenCalled();
    },
  );
});

describe('@upstash/redis GET deserialization of switch values (PR #81 review)', () => {
  // The real SDK over the guard, downstream a mock in-memory store: no network. Shows why the
  // live suites compare exact stored strings with a raw (`automaticDeserialization: false`)
  // client: the default client JSON-decodes replies, while Lua compares the stored string.
  const SCOPE = 'nicode:test:adm0123456789ab';
  const KEY = `${SCOPE}:control:chat`;

  async function withStore(work: (clients: { redis: Redis; raw: Redis }) => Promise<void>) {
    const store = new Map<string, string>();
    const sentValues: unknown[] = [];
    const forward = vi.fn<typeof fetch>(async (_input, init) => {
      const [name, key, value] = JSON.parse(String(init?.body)) as [string, string, unknown];
      if (name === 'set') {
        sentValues.push(value);
        store.set(key, String(value));
        return new Response(JSON.stringify({ result: 'OK' }));
      }
      return new Response(JSON.stringify({ result: store.get(key) ?? null }));
    });
    const guard = createUpstashLiveFetch({
      restUrl: REST,
      namespace: NS,
      allowedCommands: new Set(['get', 'set']),
      controlScope: () => SCOPE,
      forward,
    });
    vi.stubGlobal(
      'fetch',
      async (input: unknown, init?: RequestInit) => (await guard.send(input, init)).response,
    );
    try {
      // The production client's transport options (`redis/client.ts`): single commands only.
      const options = {
        url: REST,
        token: TOKEN,
        retry: false,
        enableAutoPipelining: false,
        enableTelemetry: false,
      } as const;
      await work({
        redis: new Redis(options),
        raw: new Redis({ ...options, automaticDeserialization: false }),
      });
      // SET always sends the string itself (never JSON-encoded): what Lua compares.
      expect(sentValues.every((value) => typeof value === 'string')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it.each([
    ['true', true],
    ['1', 1],
    ['enabled', 'enabled'],
    ['disabled', 'disabled'],
    ['Enabled', 'Enabled'],
    [' enabled', ' enabled'],
    ['enabled ', 'enabled '],
    ['ENABLED', 'ENABLED'],
  ] as const)(
    'stored %j: default GET → %j; raw GET → the exact string',
    async (stored, decoded) => {
      await withStore(async ({ redis, raw }) => {
        await redis.set(KEY, stored, { ex: 60 });
        expect(await redis.get(KEY)).toBe(decoded);
        expect(await raw.get(KEY)).toBe(stored);
      });
    },
  );
});

describe('bounded sorted-set fixtures (PR #82 review): the guard layer under the shared fixture', () => {
  // The real fixture script; the helper's own stricter checks are in `liveFixtures.test.ts`.
  const SCOPE = 'nicode:test:gen0123456789ab';
  const FIXTURE = SEED_ZSET_SCRIPT;
  const RULES = { namespace: NS, allowedCommands: ALLOWED, controlScope: () => SCOPE };
  function mocked() {
    const forward = vi.fn<typeof fetch>(async () => new Response('{"result":1}'));
    const guard = createUpstashLiveFetch({ restUrl: REST, forward, ...RULES });
    return { forward, guard, send: (body: unknown) => guard.send(REST, command(body)) };
  }

  it.each([
    ['spending ledger (wrong type)', `${SCOPE}:quota:chat:global:spend:day:2026-12-25`],
    ['generation day (wrong type)', `${SCOPE}:quota:chat:global:gen:day:2026-12-25`],
    ['generation minute log', `${SCOPE}:quota:chat:global:gen:min`],
  ])('%s in the own scope: forwarded, exactly one key recorded', async (_l, key) => {
    const { send, forward, guard } = mocked();
    // A member that looks like a real key is an argument, never a key.
    await send(['eval', FIXTURE, 1, key, '3600000', '1', 'nicode:production:control:chat']);
    expect(forward).toHaveBeenCalledTimes(1);
    expect([...guard.keys]).toEqual([key]);
  });

  it.each([
    [
      'production ledger',
      'nicode:production:quota:chat:global:spend:day:2026-12-25',
      'key-outside-namespace',
    ],
    [
      'development minute log',
      'nicode:development:quota:chat:global:gen:min',
      'key-outside-namespace',
    ],
    ['bare test control key', 'nicode:test:control:chat', 'control-key-outside-scope'],
    [
      "another scope's control key",
      'nicode:test:gen0123456789ac:control:chat',
      'control-key-outside-scope',
    ],
  ])('%s: refused before sending; nothing forwarded or recorded', async (_l, key, expected) => {
    const { send, forward, guard } = mocked();
    expect(await refusal(() => send(['eval', FIXTURE, 1, key, '3600000', '1', 'x']))).toBe(
      expected,
    );
    expect(forward).not.toHaveBeenCalled();
    expect(guard.keys.size).toBe(0);
  });

  it('a plain ZADD is refused by an allowlist without it (no live suite allows one now)', async () => {
    const { send, forward } = mocked();
    expect(await refusal(() => send(['zadd', `${SCOPE}:quota:chat:global:gen:min`, 1, 'x']))).toBe(
      'command-not-allowed',
    );
    expect(forward).not.toHaveBeenCalled();
  });
});
