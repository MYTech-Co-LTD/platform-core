// ports.ts — forms 模块对宿主的只读能力供给（F0：目标件发布校验）。
// 只读本模块 schema；宿主不得直读 forms.*（B1）。
import type { Pool } from 'pg'
import type { ModulePorts } from '@platform/sdk'
import { analyticsEnabledOf, fieldDeclsOf } from './domain/contract'
import { bodyAt, headVersion } from './storage'

export function createFormsPorts({ pool }: { pool: Pool }): ModulePorts {
  return {
    async getFormContract({ org, assetId }) {
      const version = await headVersion(pool, org, assetId)
      if (version === null) return null
      const body = await bodyAt(pool, org, assetId, version)
      if (body === null) return null
      return {
        publishedVersion: version,
        fields: fieldDeclsOf(body).map((f) => f.field),
        analyticsEnabled: analyticsEnabledOf(body),
      }
    },
  }
}
