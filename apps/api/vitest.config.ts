import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Resolves the path aliases declared in tsconfig.json, including the ones
  // added by `nest g library`. Requires Vite 8, which ships this option.
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.spec.ts'],
    // 默认 5s 在 CI 共享 runner（2 核）上不够：一批重 DB 用例本地就要 3~4s，
    // CI 上必然越线超时（run #17/#19/#20 的 flaky failure 均源于此）
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
