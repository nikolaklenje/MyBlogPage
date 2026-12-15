/// <reference types="node" />
/**
 * TEMPORARY research script (Task 3.4.1): calibrates local token estimates against Gemini's
 * `countTokens` and the input usage Gemini reports for a real generation.
 *
 * Not part of the app: outside `src/`, not imported anywhere, not type-checked by the app's
 * tsconfig (`.mts`), never built by Next. Runs only on explicit opt-in, never in production:
 *
 *   RUN_GEMINI_TOKEN_CALIBRATION=1 node scripts/research/geminiTokenCalibration.mts
 *
 * - Synthetic content only (no visitor data, no personal data, no secrets).
 * - The request body is the one the AI SDK would send: it is captured by a fetch that throws
 *   before anything leaves the process, then counted with `countTokens` as a
 *   `generateContentRequest`, then sent once for real.
 * - Generations: output capped at 16 tokens, `reasoning: 'minimal'`, `maxRetries: 0`.
 * - Prints counts, timings and HTTP status codes only — never content, errors or the key.
 */
import { randomBytes } from 'node:crypto';
import { createGoogle } from '@ai-sdk/google';
import { convertToModelMessages, generateText } from 'ai';
import type { ModelMessage, UIMessage } from 'ai';

if (process.env.NODE_ENV === 'production' || process.env.RUN_GEMINI_TOKEN_CALIBRATION !== '1') {
  console.error('Refusing to run: set RUN_GEMINI_TOKEN_CALIBRATION=1 (never in production).');
  process.exit(1);
}

// The app's real instructions and model ID (no copies that could drift). Node needs the `.ts`
// extension at runtime, which TypeScript only accepts with `allowImportingTsExtensions`, so the
// modules are loaded dynamically and typed through extension-less type-only imports.
const appModule = (path: string) =>
  new URL(`../../src/library/ai/${path}.ts`, import.meta.url).href;
const { CHAT_INSTRUCTIONS } = (await import(
  appModule('prompts')
)) as typeof import('../../src/library/ai/prompts');
const { CHAT_MODEL_ID } = (await import(
  appModule('model')
)) as typeof import('../../src/library/ai/model');
process.loadEnvFile('.env.local');
const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();
if (!apiKey) {
  console.error('GOOGLE_GENERATIVE_AI_API_KEY is not configured.');
  process.exit(1);
}

const API = 'https://generativelanguage.googleapis.com/v1beta';
const requests = { countTokens: 0, generate: 0, failed: 0 };

// --- Synthetic cases ------------------------------------------------------------------------

const repeatTo = (text: string, length: number) =>
  text.repeat(Math.ceil(length / text.length)).slice(0, length);

const EN =
  "Software engineering is the practice of designing, building and maintaining systems that keep working as requirements change. Good engineers write tests, review each other's code and measure before they optimise. ";
const SR_LATIN =
  'Softversko inženjerstvo je praksa projektovanja, izgradnje i održavanja sistema koji nastavljaju da rade dok se zahtevi menjaju. Dobri inženjeri pišu testove, pregledaju tuđi kod i mere pre nego što optimizuju. ';
const SR_CYRILLIC =
  'Софтверско инжењерство је пракса пројектовања, изградње и одржавања система који настављају да раде док се захтеви мењају. Добри инжењери пишу тестове, прегледају туђи код и мере пре него што оптимизују. ';
const ES =
  'La ingeniería de software es la práctica de diseñar, construir y mantener sistemas que siguen funcionando cuando cambian los requisitos. Los buenos ingenieros escriben pruebas, revisan el código ajeno y miden antes de optimizar. ';
const ZH =
  '软件工程是设计、构建和维护系统的实践，使系统在需求变化时仍能正常工作。优秀的工程师编写测试，审查彼此的代码，并在优化之前进行测量。';
const JA =
  'ソフトウェア工学とは、要件が変わっても動作し続けるシステムを設計、構築、保守する実践です。優れたエンジニアはテストを書き、互いのコードをレビューし、最適化の前に計測します。';
const EMOJI =
  'Great job 🎉🚀! Family: 👨‍👩‍👧‍👦, flags 🇷🇸🇪🇸🇯🇵, skin tones 👍🏽👋🏿, math ∑∫√∞ ≠ ≤, arrows ⇄ ↯, accents ñ é ü ć š ž đ. ';
const TS = `export async function retry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); } catch (error) { lastError = error; await new Promise((r) => setTimeout(r, 2 ** i * 100)); }
  }
  throw lastError;
}
`;
const JSON_TEXT = JSON.stringify(
  Array.from({ length: 40 }, (_, i) => ({
    id: i,
    name: `item-${i}`,
    tags: ['a', 'b'],
    price: i * 1.5,
    active: i % 2 === 0,
  })),
);
const MARKDOWN = `## Release notes\n\n| Feature | Status | Owner |\n| --- | --- | --- |\n| Streaming | **done** | team-a |\n| Quotas | _in review_ | team-b |\n\n- [x] Tests\n- [ ] Docs\n\n> Note: see \`chat.ts\` for details.\n\n`;

/** Printable ASCII with no structure: a worst case for tokens per character. */
const randomAscii = (length: number) =>
  Array.from(randomBytes(length), (b) => String.fromCharCode(33 + (b % 94))).join('');
/** Random code points from several scripts and symbol blocks: a worst case for tokens per char. */
function randomUnicode(length: number) {
  const ranges = [
    [0x0400, 0x04ff],
    [0x0590, 0x05ff],
    [0x0e00, 0x0e7f],
    [0x3040, 0x30ff],
    [0x4e00, 0x9fff],
    [0xac00, 0xd7a3],
    [0x2200, 0x22ff],
    [0x1f300, 0x1f5ff],
  ];
  let out = '';
  for (const b of randomBytes(length)) {
    const [lo, hi] = ranges[b % ranges.length];
    out += String.fromCodePoint(lo + ((b * 7919) % (hi - lo)));
    if (out.length >= length) break;
  }
  return out.slice(0, length);
}

let id = 0;
const user = (text: string): UIMessage => ({
  id: `u${id++}`,
  role: 'user',
  parts: [{ type: 'text', text }],
});
const assistant = (text: string): UIMessage => ({
  id: `a${id++}`,
  role: 'assistant',
  parts: [{ type: 'text', text }],
});

/** Splits a long text across alternating turns within the current per-message char limits. */
function conversation(text: string): UIMessage[] {
  const messages: UIMessage[] = [];
  for (let i = 0, turn = 0; i < text.length; turn++) {
    const size = turn % 2 === 0 ? 3_900 : 7_800;
    messages.push((turn % 2 === 0 ? user : assistant)(text.slice(i, i + size)));
    i += size;
  }
  if (messages.at(-1)?.role !== 'user') messages.push(user('Summarise the above in one sentence.'));
  return messages;
}

const cases: [name: string, messages: UIMessage[]][] = [
  ['instructions + "Hi"', [user('Hi')]],
  [
    'short English question',
    [user('What is the difference between TypeScript interfaces and type aliases?')],
  ],
  ['long English (3,900 chars)', [user(repeatTo(EN, 3_900))]],
  ['Serbian Latin (3,900)', [user(repeatTo(SR_LATIN, 3_900))]],
  ['Serbian Cyrillic (3,900)', [user(repeatTo(SR_CYRILLIC, 3_900))]],
  ['Spanish (3,900)', [user(repeatTo(ES, 3_900))]],
  ['Chinese (3,900)', [user(repeatTo(ZH, 3_900))]],
  ['Japanese (3,900)', [user(repeatTo(JA, 3_900))]],
  ['emoji + symbols (3,900)', [user(repeatTo(EMOJI, 3_900))]],
  ['TypeScript (3,900)', [user(repeatTo(TS, 3_900))]],
  ['JSON (3,900)', [user(JSON_TEXT.slice(0, 3_900))]],
  ['Markdown (3,900)', [user(repeatTo(MARKDOWN, 3_900))]],
  ['unbroken "x" ×3,900', [user('x'.repeat(3_900))]],
  ['random base64 (3,900)', [user(randomBytes(3_000).toString('base64').slice(0, 3_900))]],
  ['random printable ASCII (3,900)', [user(randomAscii(3_900))]],
  ['random Unicode mix (3,900)', [user(randomUnicode(3_900))]],
  [
    'multi-turn, 13 short turns',
    // 13 turns: ends on a user turn, as the app's validation requires
    Array.from({ length: 13 }, (_, i) =>
      (i % 2 === 0 ? user : assistant)(repeatTo(i % 2 === 0 ? EN : SR_LATIN, 280)),
    ),
  ],
  ['multi-turn, 24k chars (current max)', conversation(repeatTo(EN + ES, 23_500))],
  ['multi-turn random ASCII, 24k chars', conversation(randomAscii(23_500))],
  ['English ≈ 8k tokens (32k chars)', conversation(repeatTo(EN, 32_000))],
];

// --- Measurement ----------------------------------------------------------------------------

type Body = Record<string, unknown>;

/** The exact JSON body the AI SDK's Google provider would POST, captured without sending it. */
async function captureBody(messages: ModelMessage[]): Promise<Body> {
  let body: Body | undefined;
  const google = createGoogle({
    apiKey,
    fetch: async (_input, init) => {
      body = JSON.parse(String(init?.body)) as Body;
      throw new Error('captured'); // nothing is sent
    },
  });
  await generateText({
    model: google(CHAT_MODEL_ID),
    instructions: CHAT_INSTRUCTIONS,
    messages,
    reasoning: 'minimal',
    maxOutputTokens: 16,
    maxRetries: 0,
  }).catch(() => undefined);
  if (!body) throw new Error('no body captured');
  return body;
}

async function countTokens(body: Body): Promise<{ total: number; ms: number }> {
  const startedAt = performance.now();
  requests.countTokens++;
  const res = await fetch(`${API}/models/${CHAT_MODEL_ID}:countTokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey ?? '' },
    body: JSON.stringify({ generateContentRequest: { model: `models/${CHAT_MODEL_ID}`, ...body } }),
  });
  const ms = performance.now() - startedAt;
  if (!res.ok) {
    requests.failed++;
    await res.body?.cancel();
    throw new Error(`countTokens HTTP ${res.status}`);
  }
  const json = (await res.json()) as { totalTokens?: number };
  return { total: Number(json.totalTokens), ms };
}

/** One real generation; returns the provider's raw `usageMetadata.promptTokenCount`. */
async function generate(messages: ModelMessage[]) {
  let promptTokenCount: number | undefined;
  const google = createGoogle({
    apiKey,
    fetch: async (input, init) => {
      requests.generate++;
      const res = await fetch(input, init);
      if (!res.ok) requests.failed++;
      else {
        const json = (await res.clone().json()) as {
          usageMetadata?: { promptTokenCount?: number };
        };
        promptTokenCount = json.usageMetadata?.promptTokenCount;
      }
      return res;
    },
  });
  const startedAt = performance.now();
  const result = await generateText({
    model: google(CHAT_MODEL_ID),
    instructions: CHAT_INSTRUCTIONS,
    messages,
    reasoning: 'minimal',
    maxOutputTokens: 16,
    maxRetries: 0,
  });
  return {
    promptTokenCount,
    sdkInputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    ms: performance.now() - startedAt,
  };
}

const textOf = (messages: UIMessage[]) =>
  CHAT_INSTRUCTIONS +
  messages
    .flatMap((m) => m.parts)
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('');

const rows: Record<string, unknown>[] = [];
const countMs: number[] = [];
const generateMs: number[] = [];
let mismatches = 0;

// Optional: ONLY=16,19 re-runs selected cases; PACE_MS spaces generations (free-tier RPM).
const only = process.env.ONLY?.split(',').map(Number);
const paceMs = Number(process.env.PACE_MS ?? 0);
for (const [index, [name, uiMessages]] of cases.entries()) {
  if (only && !only.includes(index)) continue;
  if (paceMs > 0) await new Promise((resolve) => setTimeout(resolve, paceMs));
  try {
    const messages = await convertToModelMessages(uiMessages);
    const body = await captureBody(messages);
    const first = await countTokens(body);
    const second = await countTokens(body); // repeatability + a warm latency sample
    countMs.push(first.ms, second.ms);
    const actual = await generate(messages);
    generateMs.push(actual.ms);

    const text = textOf(uiMessages);
    const chars = text.length; // UTF-16 code units, as the server's validation counts
    const bytes = Buffer.byteLength(text, 'utf8');
    const truth = actual.promptTokenCount ?? Number.NaN;
    if (first.total !== truth || second.total !== first.total) mismatches++;
    const err = (estimate: number) => `${Math.round(((estimate - truth) / truth) * 100)}%`;
    rows.push({
      case: name,
      msgs: uiMessages.length,
      chars,
      bytes,
      countTokens: first.total,
      'prompt usage': truth,
      'sdk input': actual.sdkInputTokens,
      'chars/4': Math.ceil(chars / 4),
      'err c/4': err(Math.ceil(chars / 4)),
      'bytes/4': Math.ceil(bytes / 4),
      'err b/4': err(Math.ceil(bytes / 4)),
      'tok/char': Math.round((truth / chars) * 1000) / 1000,
      'tok/byte': Math.round((truth / bytes) * 1000) / 1000,
      out: actual.outputTokens,
    });
  } catch (error) {
    // Never the provider's message: only our own status text, or the error's name and status.
    const status = (error as { statusCode?: number }).statusCode;
    const own = error instanceof Error && /^countTokens HTTP \d+$/.test(error.message);
    rows.push({
      case: name,
      error: own
        ? (error as Error).message
        : `${error instanceof Error ? error.name : 'error'} ${status ?? ''}`,
    });
  }
}

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const median = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  return {
    n: s.length,
    medianMs: Math.round(median),
    minMs: Math.round(s[0]),
    maxMs: Math.round(s.at(-1) ?? 0),
  };
};

console.log(`model: ${CHAT_MODEL_ID}`);
console.table(rows);
console.log('countTokens latency', stats(countMs));
console.log('generateText (16 output tokens) latency', stats(generateMs));
console.log('requests', requests, '| countTokens ≠ prompt usage (or not repeatable):', mismatches);
