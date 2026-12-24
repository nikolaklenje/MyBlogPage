import { randomBytes } from 'node:crypto';
import { GEMINI_ORIGIN } from '@/__tests__/helpers/geminiLiveFetch';

/**
 * Test-only network guards for live suites that run the real route against real services.
 *
 * - `classifyLiveDestination` decides where an outgoing request may go, by exact parsed origin
 *   (never a string prefix, so `https://<upstash-host>.attacker.example` or a path that merely
 *   contains a trusted host is refused). Gemini requests are then checked in full by
 *   `createGeminiLiveFetch`.
 * - `createUpstashLiveFetch` forwards only single Redis REST commands to the configured
 *   database: exact origin and path (the client's base URL — `/pipeline`, `/multi-exec` and
 *   anything else are refused; auto-pipelining is off in `redis/client.ts`), POST with a JSON
 *   command array, an allowlisted command, and keys inside the test namespace. Redirects are
 *   never followed (`redirect: 'error'`), so the token header can't be carried elsewhere.
 * - Emergency-switch control keys (`…:control:chat`, Task 3.6.2) get a stricter rule than the
 *   namespace prefix, because a real environment's switch is persistent and `nicode:test:` alone
 *   would still admit `nicode:test:control:chat` (the bare test environment's switch) or another
 *   execution's: `checkControlKeyCommand` allows a command naming a control key only for the
 *   CURRENT random test scope's exact key, only a short list of commands, and a SET only with a
 *   bounded expiry (`TEST_CONTROL_KEY_TTL_SECONDS`), so an interrupted run leaves nothing
 *   persistent. Suites write it through `testControlKey(scope)`.
 *
 * Only URL strings and `URL` objects are accepted: a `Request` could carry its own method, body
 * and redirect mode past these checks. Refusals throw `LiveNetworkRefusedError` with a fixed
 * message — never the URL, headers, body, keys or token — and nothing refused is ever sent.
 */

export type LiveNetworkRefusal =
  | 'unsupported-input'
  | 'invalid-url'
  | 'unexpected-destination'
  | 'unexpected-endpoint'
  | 'unexpected-method'
  | 'invalid-command'
  | 'command-not-allowed'
  | 'key-outside-namespace'
  | 'control-key-outside-scope'
  | 'control-key-command-not-allowed'
  | 'control-key-without-expiry';

export class LiveNetworkRefusedError extends Error {
  readonly refusal: LiveNetworkRefusal;

  constructor(refusal: LiveNetworkRefusal) {
    super(`Live request refused: ${refusal}`);
    this.name = 'LiveNetworkRefusedError';
    this.refusal = refusal;
  }
}

export type LiveDestination = 'gemini' | 'upstash' | 'local';

function parseInput(input: unknown): URL {
  if (typeof input !== 'string' && !(input instanceof URL)) {
    throw new LiveNetworkRefusedError('unsupported-input');
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new LiveNetworkRefusedError('invalid-url');
  }
  if (url.username !== '' || url.password !== '' || url.hash !== '') {
    throw new LiveNetworkRefusedError('unexpected-destination');
  }
  return url;
}

/**
 * Classifies a request by exact origin. `local` is the suite's own test server and only its
 * `/api/chat` endpoint (no query).
 */
export function classifyLiveDestination(
  input: unknown,
  origins: { upstashRestUrl: string; localBaseUrl: string },
): LiveDestination {
  const url = parseInput(input);
  if (url.origin === GEMINI_ORIGIN) return 'gemini';
  if (url.origin === new URL(origins.upstashRestUrl).origin) return 'upstash';
  if (url.origin === new URL(origins.localBaseUrl).origin) {
    if (url.pathname !== '/api/chat' || url.search !== '') {
      throw new LiveNetworkRefusedError('unexpected-endpoint');
    }
    return 'local';
  }
  throw new LiveNetworkRefusedError('unexpected-destination');
}

export type UpstashCommand = { name: string; keys: string[] };

/** The keys a supported command touches (EVAL/EVALSHA: the declared KEYS only). */
function commandKeys(name: string, command: readonly unknown[]): string[] {
  if (name === 'time') return [];
  if (name === 'evalsha' || name === 'eval') {
    const count = Number(command[2]);
    if (!Number.isSafeInteger(count) || count < 0 || 3 + count > command.length) {
      throw new LiveNetworkRefusedError('invalid-command');
    }
    // The rate limiter passes an empty-string key for an unused slot; it names no key.
    return command
      .slice(3, 3 + count)
      .map(String)
      .filter((key) => key !== '');
  }
  return (name === 'del' || name === 'exists' ? command.slice(1) : command.slice(1, 2)).map(String);
}

function parseCommand(body: unknown): { name: string; raw: unknown[] } {
  if (typeof body !== 'string') throw new LiveNetworkRefusedError('invalid-command');
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new LiveNetworkRefusedError('invalid-command');
  }
  if (!Array.isArray(raw) || typeof raw[0] !== 'string') {
    throw new LiveNetworkRefusedError('invalid-command');
  }
  const name = raw[0].toLowerCase();
  return { name, raw };
}

/**
 * Safety expiry of every TEST control key: generous (6 h) so no test ever sees its switch
 * expire, yet an interrupted run cannot leave a persistent key. Real environment control keys
 * have no expiry; tests never touch them.
 */
export const TEST_CONTROL_KEY_TTL_SECONDS = 21_600;

/** A random scope from `createLiveTestScope` (or the suites' equivalent): never a bare prefix. */
const TEST_SCOPE_PATTERN = /^nicode:test:[a-z]{1,8}[0-9a-f]{12}$/;
/** Any key with a `control` segment counts as a control key (so near-misses are covered too). */
const CONTROL_SEGMENT = /(^|:)control(:|$)/;
/** Commands a suite may send for a control key: set up, read, verify, run the scripts, clean up. */
const CONTROL_KEY_COMMANDS = new Set([
  'set',
  'get',
  'del',
  'exists',
  'ttl',
  'pttl',
  'evalsha',
  'eval',
]);

/**
 * True for any key the control-key rule applies to. Suites whose scope changes per test delete
 * each test's control key in `afterEach` (while that scope is current) and leave control keys
 * out of their end-of-suite cleanup, which the rule would refuse.
 */
export function isControlKey(key: string): boolean {
  return CONTROL_SEGMENT.test(key);
}

/** True only for one random live-test scope (`nicode:test:<label><12 hex>`), never a bare prefix. */
export function isRandomLiveTestScope(scope: string): boolean {
  return TEST_SCOPE_PATTERN.test(scope);
}

/**
 * The emergency-switch key of ONE random live-test scope (`nicode:test:<label><12 hex>`).
 * Throws for anything else — `nicode:test` itself, a real environment's namespace, a malformed
 * scope — so a suite can never construct (and then write) another environment's switch.
 */
export function testControlKey(scope: string): string {
  if (!isRandomLiveTestScope(scope)) throw new Error('not a random live-test scope');
  return `${scope}:control:chat`;
}

/**
 * Checks one Redis command against the control-key rules. `currentScope` is the scope of the
 * test that is running NOW; a command naming any other control key, or sent while no valid
 * scope is current, is refused. Returns the refusal, or undefined when allowed. Pure: callers
 * run it before forwarding anything.
 */
export function checkControlKeyCommand(
  name: string,
  raw: readonly unknown[],
  keys: readonly string[],
  currentScope: string | undefined,
): LiveNetworkRefusal | undefined {
  const controlKeys = keys.filter((key) => CONTROL_SEGMENT.test(key));
  if (controlKeys.length === 0) return undefined;
  const allowed =
    currentScope !== undefined && TEST_SCOPE_PATTERN.test(currentScope)
      ? `${currentScope}:control:chat`
      : undefined;
  if (!allowed || controlKeys.some((key) => key !== allowed)) return 'control-key-outside-scope';
  if (!CONTROL_KEY_COMMANDS.has(name)) return 'control-key-command-not-allowed';
  if (name === 'set' && !hasBoundedExpiry(raw.slice(3))) return 'control-key-without-expiry';
  return undefined;
}

/** SET options carry exactly one EX (s) or PX (ms) within the test TTL, and no KEEPTTL. */
function hasBoundedExpiry(options: readonly unknown[]): boolean {
  const names = options.map((option) => String(option).toLowerCase());
  if (names.includes('keepttl')) return false;
  const units = names.flatMap((option, i) => (option === 'ex' || option === 'px' ? [i] : []));
  if (units.length !== 1) return false;
  const amount = Number(options[units[0] + 1]);
  const seconds = names[units[0]] === 'px' ? amount / 1000 : amount;
  return Number.isSafeInteger(amount) && amount > 0 && seconds <= TEST_CONTROL_KEY_TTL_SECONDS;
}

/** The command rules shared by `createUpstashLiveFetch` and suites with their own transport. */
export type UpstashCommandRules = {
  /** Every key must start with `${namespace}:`. */
  namespace: string;
  allowedCommands: ReadonlySet<string>;
  /**
   * The current test's exact random scope, read per command. Without it, every command that
   * names a control key is refused (`control-key-outside-scope`).
   */
  controlScope?: () => string | undefined;
};

/**
 * Validates one Redis REST command body (a JSON array) against the rules and returns its name
 * and EVERY key it names: all keys of DEL / EXISTS, the declared KEYS of EVAL / EVALSHA (count
 * checked), the key of any other allowlisted command. Throws `LiveNetworkRefusedError` for a
 * malformed body, an unlisted command, a key outside the namespace, or a control-key violation.
 * Pure — nothing is sent or recorded — so suites with their own fetch hook (`chatRoute.live`,
 * `chatQuota.live`) use exactly the logic the guard tests cover, before forwarding anything.
 */
export function validateUpstashCommand(body: unknown, rules: UpstashCommandRules): UpstashCommand {
  const { name, raw } = parseCommand(body);
  if (!rules.allowedCommands.has(name)) {
    throw new LiveNetworkRefusedError('command-not-allowed');
  }
  const commandKeyList = commandKeys(name, raw);
  if (name !== 'time' && commandKeyList.length === 0) {
    throw new LiveNetworkRefusedError('invalid-command');
  }
  if (!commandKeyList.every((key) => key.startsWith(`${rules.namespace}:`))) {
    throw new LiveNetworkRefusedError('key-outside-namespace');
  }
  const controlRefusal = checkControlKeyCommand(name, raw, commandKeyList, rules.controlScope?.());
  if (controlRefusal) throw new LiveNetworkRefusedError(controlRefusal);
  return { name, keys: commandKeyList };
}

export function createUpstashLiveFetch(options: {
  restUrl: string;
  namespace: string;
  allowedCommands: ReadonlySet<string>;
  forward: typeof fetch;
  /**
   * The current test's exact random scope, read per command. Without it, every command that
   * names a control key is refused (`control-key-outside-scope`).
   */
  controlScope?: () => string | undefined;
}) {
  const base = new URL(options.restUrl.replace(/\/$/, ''));
  if (base.protocol !== 'https:' || base.search !== '' || base.hash !== '' || base.username) {
    throw new Error('UPSTASH_REDIS_REST_URL must be a plain https:// URL');
  }
  // The Redis client posts single commands to its base URL exactly (trailing slash removed).
  const commandPath = base.pathname;
  /** Every key a forwarded command named — the exact set the suite deletes in cleanup. */
  const keys = new Set<string>();

  /** Validates, records the keys, then forwards. Returns the parsed command with the response. */
  async function send(
    input: unknown,
    init?: RequestInit,
  ): Promise<{ command: UpstashCommand; response: Response }> {
    const url = parseInput(input);
    if (url.origin !== base.origin) throw new LiveNetworkRefusedError('unexpected-destination');
    if (url.pathname !== commandPath || url.search !== '') {
      throw new LiveNetworkRefusedError('unexpected-endpoint');
    }
    if (init?.method !== 'POST') throw new LiveNetworkRefusedError('unexpected-method');
    const command = validateUpstashCommand(init.body, options);
    for (const key of command.keys) keys.add(key); // only after every check passed
    const response = await options.forward(url.href, { ...init, redirect: 'error' });
    return { command, response };
  }

  return { send, keys: keys as ReadonlySet<string> };
}

/**
 * A fresh Redis key scope for one live-suite execution: `nicode:test:<label><12 hex>`. The
 * application-wide quota counters live under the namespace, so two executions (or two tests)
 * that share one would share — and could delete — each other's global counters. Pass the scope
 * to both the mocked `getKeyNamespace` and `createUpstashLiveFetch`, so the guard refuses (never
 * forwards) any key of another scope, and exact cleanup only ever sees this scope's keys. The
 * fixed-length suffix keeps one scope from being a string prefix of another.
 */
export function createLiveTestScope(label: string, parent = 'nicode:test'): string {
  if (!/^[a-z]{1,8}$/.test(label)) throw new Error('scope label: 1–8 lowercase letters');
  return `${parent}:${label}${randomBytes(6).toString('hex')}`;
}

export type ScriptOperationVerdict =
  | 'ok'
  | 'missing'
  | 'not-expected'
  | 'unexpected-command'
  | 'eval-without-evalsha'
  | 'duplicate-evalsha'
  | 'too-many-eval';

/**
 * Checks the Upstash commands one logical script operation (a quota stage) sent: exactly one
 * EVALSHA, optionally followed by exactly one EVAL — the SDK's fallback after NOSCRIPT, which a
 * cold script cache legitimately causes. `reached: false` means the stage must send nothing.
 * Pure (command names in send order), so warm, cold and duplicate cases are testable without
 * touching the shared Redis script cache.
 */
export function checkScriptOperation(
  commands: readonly string[],
  reached: boolean,
): ScriptOperationVerdict {
  if (!reached) return commands.length === 0 ? 'ok' : 'not-expected';
  if (commands.length === 0) return 'missing';
  if (commands.some((name) => name !== 'evalsha' && name !== 'eval')) return 'unexpected-command';
  if (commands[0] !== 'evalsha') return 'eval-without-evalsha';
  if (commands.filter((name) => name === 'evalsha').length > 1) return 'duplicate-evalsha';
  if (commands.length > 2) return 'too-many-eval';
  return 'ok';
}
