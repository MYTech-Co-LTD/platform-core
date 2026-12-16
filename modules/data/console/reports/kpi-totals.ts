// kpi-totals.ts — KPI / 表格共用的「显式合计」取数（P4-1 从 KpiCard.tsx 抽出）。
//
// 为什么要抽出来：P4-1 起「时间进度」是 KPI 着色与表格着色共用的参照，同一条合计必须全页只发一次。
// 走的还是 KPI 卡一直走的那条路——`/query` 的显式合计（`args.total === true`）：授权 / 脱敏 / 审计与
// 任何查询同一条链，不另开端点。**不在前端对明细行求和**（明细可能被 LIMIT 截断，前端求和就是错数）。
//
// 缓存（30s + in-flight 去重）：一张报表的多张卡 / 多张表会复用同一批指标，不去重首屏请求数会翻倍。
// 只缓存**成功**的回包；失败立即剔除，不把一次瞬时错误钉 30 秒。
import { apiSend } from '../lib/api'

/** 一条显式合计的回包面：合计值 + 该指标来源的水位与物化时间（指标没声明来源时为 null）。 */
export interface TotalFace {
  total: number | null
  /** 最新有数日（`YYYY-MM-DD`）。 */
  watermark: string | null
  /** 该来源的最新物化时间（`YYYY-MM-DD HH:mm`，北京时间）。 */
  materialized_at: string | null
}

const TOTAL_TTL_MS = 30_000
const totalCache = new Map<string, { at: number; value: Promise<TotalFace> }>()

/** 测试钩子：清空合计缓存（用例之间 mock 结果不同）。 */
export function resetTotalCache(): void {
  totalCache.clear()
}

const NO_DATA: TotalFace = { total: null, watermark: null, materialized_at: null }

/** 单个指标的显式合计。回包没有 `total`（不可加 / 空集为 null）⇒ total 为 null。 */
export async function totalOf(metricId: string, args: Record<string, unknown>): Promise<TotalFace> {
  const bodyKeys = { metricId, args: { ...args, total: true } }
  const key = JSON.stringify(bodyKeys)
  const hit = totalCache.get(key)
  if (hit !== undefined && Date.now() - hit.at < TOTAL_TTL_MS) return hit.value
  const value = (async (): Promise<TotalFace> => {
    const body = await apiSend('/query', 'POST', bodyKeys) as {
      total?: number | string | null
      watermark?: unknown
      materialized_at?: unknown
    }
    const n = body.total === undefined || body.total === null ? Number.NaN : Number(body.total) // pg numeric 常以字符串回来
    return {
      total: Number.isFinite(n) ? n : null,
      watermark: typeof body.watermark === 'string' ? body.watermark : null,
      materialized_at: typeof body.materialized_at === 'string' ? body.materialized_at : null,
    }
  })()
  totalCache.set(key, { at: Date.now(), value })
  value.catch(() => { totalCache.delete(key) })
  return value
}
export { NO_DATA }
