import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: '@yuriai/gateway',
    environment: 'node',
    include: ['src/**/*.test.ts'],
    fileParallelism: false,
    isolate: true,
    pool: 'forks',
  },
});
