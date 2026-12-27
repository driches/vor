import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'tests/**/*.test.ts',
      'src/**/*.test.ts',
      'src/**/*.test.tsx',
      'scripts/**/*.test.ts',
      'dashboard/src/**/*.test.ts',
    ],
    exclude: ['node_modules', 'dist', 'tests/e2e/**', 'tests/fixtures/**'],
    environment: 'node',
    testTimeout: 10_000,
    passWithNoTests: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      exclude: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/types.ts'],
    },
  },
});
