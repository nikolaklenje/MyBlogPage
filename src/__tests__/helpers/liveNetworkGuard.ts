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
  | 'key-outside-namespace';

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

export function createUpstashLiveFetch(options: {
  restUrl: string;
  namespace: string;
  allowedCommands: ReadonlySet<string>;
  forward: typeof fetch;
}) {
  const base = new URL(options.restUrl.replace(/\/$/, ''));
  if (base.protocol !== 'https:' || base.search !== '' || base.hash !== '' || base.username) {
    throw new Error('UPSTASH_REDIS_REST_URL must be a plain https:// URL');
  }
  // The Redis client posts single commands to its base URL exactly (trailing slash removed).
  const commandPath = base.pathname;
  const prefix = `${options.namespace}:`;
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
    const { name, raw } = parseCommand(init.body);
    if (!options.allowedCommands.has(name)) {
      throw new LiveNetworkRefusedError('command-not-allowed');
    }
    const commandKeyList = commandKeys(name, raw);
    if (name !== 'time' && commandKeyList.length === 0) {
      throw new LiveNetworkRefusedError('invalid-command');
    }
    if (!commandKeyList.every((key) => key.startsWith(prefix))) {
      throw new LiveNetworkRefusedError('key-outside-namespace');
    }
    for (const key of commandKeyList) keys.add(key);
    const response = await options.forward(url.href, { ...init, redirect: 'error' });
    return { command: { name, keys: commandKeyList }, response };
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
