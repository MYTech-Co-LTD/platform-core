import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { parse as parseYaml } from 'yaml'
import { ManifestSchema, TENANT_STORAGE, defineModule } from '@platform/sdk'
import type { Identity, TenantStorageConfig } from '@platform/sdk'
import { registerTicketManage } from './routes/ticket-manage'
import { registerSettlementOrders } from './routes/settlement-orders'
import { registerTicketExport } from './routes/ticket-export'
import { registerTicketDelete } from './routes/ticket-delete'
import { registerTicketGuest } from './routes/ticket-guest'
import { registerRule } from './routes/rule'
import { registerDictionary } from './routes/dictionary'
import { registerMasterData } from './routes/masterdata'
import { registerAttachmentGuest, registerAttachmentGc, registerAttachmentManage } from './routes/attachment'
import { registerRegistrationGuest } from './routes/registration-guest'
import { registerRegistrationManage } from './routes/registration-manage'
import { registerLinksManage } from './routes/links-manage'
import type { RouteCtx } from './routes/context'

// 装配形状照 modules/demo/index.ts（本仓模块的唯一范式）。
// 门禁由宿主按 manifest 声明施加（M1 闭债 R2）——模块侧【不写】requireScope。
const manifest = ManifestSchema.parse(
  parseYaml(readFileSync(new URL('./manifest.yaml', import.meta.url), 'utf8')),
)

export default defineModule({
  manifest,
  createRouter: ({ pool, identityLinks, notify }) => {
    // ⚠️ 装载期**不读任何配置**（M3c 步 4）：存储配置由宿主按请求投影进 `TENANT_STORAGE`，
    // 各 handler 自己 `c.get`。这里读 env 是步 4 之前的形态，已消灭——它带来的正是
    // 「多租户同进程必然共用一份配置」。
    const r = new Hono<{ Variables: { identity: Identity; [TENANT_STORAGE]?: TenantStorageConfig } }>()
    // storage 已从 RouteCtx 消失，配置改为按请求取；identityLinks 可缺省（旧宿主不注入）
    const ctx: RouteCtx = { pool, identityLinks, notify }

    // ⚠️ 导出必须先于 ticket-manage 注册：`/tickets/export` 与 `/tickets/:id` 同为两段 GET，
    // 先注册 `:id` 会让 export 被当成 id（路由优先级不靠猜）。
    registerTicketExport(r, ctx)
    registerTicketManage(r, ctx)
    registerTicketDelete(r, ctx)
    registerTicketGuest(r, ctx)
    registerSettlementOrders(r, ctx)
    registerRule(r, ctx)
    registerDictionary(r, ctx)
    registerMasterData(r, ctx)
    registerAttachmentGuest(r, ctx)
    registerAttachmentManage(r, ctx)
    registerAttachmentGc(r, ctx)
    registerRegistrationGuest(r, ctx)
    registerRegistrationManage(r, ctx)
    registerLinksManage(r, ctx)
    return r
  },
})
