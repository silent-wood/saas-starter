import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    // e2e 不走 main.ts，必须在用例求值前把 .env 读进 process.env，
    // 否则 prisma.service 顶层拿不到 DATABASE_URL（详见该文件注释）
    setupFiles: ['./test/setup-env.ts'],
    include: ['**/*.e2e-spec.ts'],
    // DB 型 e2e 单测普遍 3-5s（bcrypt + 模块装配 + 真实库往返），并行负载下
    // 会撞 vitest 默认 5s 线——放宽到 30s，只当兜底不当基准
    testTimeout: 30_000,
  },
});
