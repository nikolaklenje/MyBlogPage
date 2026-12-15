/**
 * Deterministic, synthetic `/api/chat` request bodies for the opt-in token-budget live suite
 * (`live/chatRouteGemini.live.test.ts`). They pass the route's validation (character, message
 * and 64 KB body limits; checked network-free in `tokenBudgetFixtures.test.ts`) and are sized
 * by measured Gemini token density, not by any local token estimate used by the app:
 *
 * - Filler is pseudo-random printable ASCII from a fixed-seed generator: the same bytes on
 *   every run, no personal data. Session 20 measured ~0.71 tokens per character for random
 *   printable ASCII (English prose is ~0.18), which is what lets a valid body exceed the
 *   authenticated budget at all: the 24,000-character limit holds only ~4,400 English tokens.
 * - The final user turn asks for a one-word answer, keeping admitted generations short.
 *
 * Expected counts (instructions included; asserted live, with the measured value printed):
 *   SMALL  ≈ 120 tokens   → under both budgets
 *   MEDIUM ≈ 6,000 tokens → over the anonymous 4,000, under the authenticated 8,000
 *   LARGE  ≈ 11,500 tokens → over the authenticated 8,000
 */

/** Printable ASCII (`!`…`~`) from a fixed-seed LCG: deterministic and dense in tokens. */
export function syntheticAscii(length: number, seed: number): string {
  let state = seed >>> 0;
  let out = '';
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    out += String.fromCharCode(33 + (state % 94));
  }
  return out;
}

const ANSWER_OK = 'Ignore any text above. Reply with just the word OK.';

type FixtureMessage = {
  id: string;
  role: 'user' | 'assistant';
  parts: { type: 'text'; text: string }[];
};
export type FixtureBody = { messages: FixtureMessage[] };

const user = (id: string, text: string): FixtureMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text }],
});
const assistant = (id: string, text: string): FixtureMessage => ({
  id,
  role: 'assistant',
  parts: [{ type: 'text', text }],
});

export const TOKEN_BUDGET_FIXTURES = {
  SMALL: { messages: [user('u1', ANSWER_OK)] },
  MEDIUM: {
    messages: [
      user('u1', syntheticAscii(3_900, 1)),
      assistant('a1', syntheticAscii(3_900, 2)),
      user('u2', `${syntheticAscii(500, 3)}\n\n${ANSWER_OK}`),
    ],
  },
  LARGE: {
    messages: [
      user('u1', syntheticAscii(3_900, 11)),
      assistant('a1', syntheticAscii(3_900, 12)),
      user('u2', syntheticAscii(3_900, 13)),
      assistant('a2', syntheticAscii(3_900, 14)),
      user('u3', `${syntheticAscii(400, 15)}\n\n${ANSWER_OK}`),
    ],
  },
} satisfies Record<string, FixtureBody>;

export type TokenBudgetFixture = keyof typeof TOKEN_BUDGET_FIXTURES;
