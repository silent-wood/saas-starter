// 环境文件加载的唯一入口（main.ts / test/setup-env.ts / prisma7.config.ts 三处共用）。
//
// 规则：
// - NODE_ENV=production → 只读 `.env.production`；其余（development / 未设置）→ 只读 `.env`。
//   两份文件互相独占、不做兜底回退：生产若回退读 `.env`，MAIL_DEV_MODE、注释掉的 COS 等
//   开发开关会静默带进生产；缺键宁可启动即挂（env.schema zod 校验报错），好过带错值上线。
// - override: false → 已存在的真实环境变量（容器 / 平台 Secrets 注入）始终优先于文件值，
//   12-factor 的标准做法；生产可以完全不落 .env 文件、纯靠环境变量运行。
// - 以 import 副作用方式生效，且必须作为所在文件的第一条 import：
//   prisma.service.ts 在模块顶层就 new PrismaClient() 并读取 process.env.DATABASE_URL，
//   ESM import 按依赖图深度优先求值，放在后面就晚了（main.ts 头部注释有完整事故链）。
import { config } from 'dotenv';
import { resolve } from 'node:path';

const file = process.env.NODE_ENV === 'production' ? '.env.production' : '.env';
config({ path: resolve(import.meta.dirname, '../../', file), override: false });
