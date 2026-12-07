import { defineConfig } from 'vitest/config';
import { sharedExclude } from '../../vitest.shared.ts';

export default defineConfig({
  test: {
    name: '@yuriai/relay-native',
    environment: 'node',
    isolate: true,
    fileParallelism: false,
    testTimeout: 30_000,
    include: ['tests/**/*.test.{js,mjs,ts}'],
    exclude: sharedExclude,
  },
});
