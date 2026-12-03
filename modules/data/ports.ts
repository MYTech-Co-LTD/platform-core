// ports.ts — data 模块对宿主的只读能力供给（F0：目标件发布校验）。
// 只读本模块 schema；宿主不得直读 data.*（B1）。
import type { Pool } from 'pg'
import type { ModulePorts } from '@platform/sdk'
import { loadMergedCatalog } from './domain/metric-store'

export function createDataPorts({ pool }: { pool: Pool }): ModulePorts {
  return {
    async getMetricRef({ org, metricId }) {
      // 合并词表：本 org 覆盖优先、平台 L1 兜底；普通 L2 撞名仍被丢弃（与四条读通道同源）。
      const metrics = await loadMergedCatalog(pool, org)
      const m = metrics.find((row) => row.id === metricId)
      if (m === undefined) return null
      return {
        id: m.id,
        grain: String(m.groupBy ?? '').split(',').map((s) => s.trim()).filter((s) => s !== ''),
        requiredScope: m.requiredScope ?? null,
      }
    },
  }
}
