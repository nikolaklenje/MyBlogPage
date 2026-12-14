import { describe, expect, it } from 'vitest';
import { getKeyNamespace, pseudonymizeSubject, pseudonymizeUserId } from '@/library/rateLimit/keys';

const SECRET = Buffer.alloc(32, 7);
const OTHER_SECRET = Buffer.alloc(32, 8);
const USER_ID = '6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b';

describe('pseudonymizeUserId', () => {
  it('is stable, case-insensitive and secret-dependent', () => {
    const pseudonym = pseudonymizeUserId(USER_ID, SECRET);
    expect(pseudonym).toMatch(/^[A-Za-z0-9_-]{43}$/); // SHA-256, base64url
    expect(pseudonymizeUserId(USER_ID.toUpperCase(), SECRET)).toBe(pseudonym);
    expect(pseudonymizeUserId(USER_ID, OTHER_SECRET)).not.toBe(pseudonym);
    expect(pseudonym).not.toContain(USER_ID);
  });

  it('is domain-separated from IP pseudonyms of the same string', () => {
    expect(pseudonymizeUserId(USER_ID, SECRET)).not.toBe(pseudonymizeSubject(USER_ID, SECRET));
  });

  it.each(['', 'admin', `${USER_ID} `, `${USER_ID}0`, '6f1c2a9e3b4d4e5f8a7b9c0d1e2f3a4b'])(
    'rejects a non-UUID %j',
    (value) => {
      expect(pseudonymizeUserId(value, SECRET)).toBeUndefined();
    },
  );
});

describe('getKeyNamespace', () => {
  it.each([
    [{ NODE_ENV: 'test' }, 'nicode:test'],
    [{ NODE_ENV: 'development', VERCEL: '1', VERCEL_ENV: 'development' }, 'nicode:development'],
    [{ NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'preview' }, 'nicode:preview'],
    [{ NODE_ENV: 'Prod:uction' }, 'nicode:unknown'],
    [{}, 'nicode:unknown'],
  ])('%j → %s', (env, expected) => {
    expect(getKeyNamespace(env)).toBe(expected);
  });
});
