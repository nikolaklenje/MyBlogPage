import { defineConfig } from 'vitest/config';
import baseConfig from './vitest.config.mts';

/**
 * Opt-in suite for tests that talk to real external services (`yarn test:live`).
 * Never part of `yarn test`: it needs credentials from `.env.local` and network access.
 * Standalone rather than `mergeConfig`, which would concatenate the base `include` list.
 */
export default defineConfig({
  resolve: baseConfig.resolve,
  test: {
    environment: 'node',
    include: ['src/**/*.live.test.ts'],
    setupFiles: ['./src/__tests__/live/loadEnv.ts'],
    restoreMocks: true,
    unstubEnvs: true,
    testTimeout: 30_000,
    // Vitest 5 hides console output of passing tests by default; the timings are the point here.
    silent: false,
  },
});
