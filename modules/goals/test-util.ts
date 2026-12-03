// test-util.ts — goals 模块测试的迁移入口（不是测试文件：tsconfig 会 typecheck 它）。
// 刻意不复制 apps/server/src/migrate.ts 的实现；重跑语义（记账表 + advisory lock）是行为契约。
import { fileURLToPath } from 'node:url'
import type { Pool } from 'pg'
import { runMigrations } from '../../apps/server/src/migrate'

export function applyMigrations(pool: Pool): Promise<string[]> {
  return runMigrations(
    pool,
    'goals',
    fileURLToPath(new URL('./migrations', import.meta.url)),
    { onMissingDir: 'error' },
  )
}
