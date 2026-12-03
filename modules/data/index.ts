import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { parse as parseYaml } from 'yaml'
import { ManifestSchema, defineModule } from '@platform/sdk'
import type { ModuleHono, ModuleVars, RouteCtx } from './routes/context'
import { registerMcp, registerMcpCurated, registerMcpRead } from './routes/mcp'
import { registerMcpManage } from './routes/mcp-manage'
import { registerMetrics } from './routes/metrics'
import { registerMetricChanges } from './routes/metric-changes'
import { registerPrivateMeasures } from './routes/private-measures'
import { registerVerifiedQuestions } from './routes/verified-questions'
import { registerQuery } from './routes/query'
import { registerQueryBatch } from './routes/query-batch'
import { registerQueryDetail } from './routes/query-detail'
import { registerBranches } from './routes/branches'
import { registerChat } from './routes/chat'
import { registerToolbox } from './routes/toolbox'
import { registerReports } from './routes/reports'
import { registerSystemMap } from './routes/system-map'
import { registerObservability } from './routes/observability'
import { registerScopes } from './routes/scopes'
import { registerMonitors } from './routes/monitors'
import { registerStoreProfiles } from './routes/store-profiles'
import { warnIfScopeModeUnrecognized } from './domain/scope'
import { createDataPorts } from './ports'

// 装配形状照 modules/demo/index.ts 与 modules/aftersales/index.ts（本仓模块的唯一范式）。
// 门禁由宿主按 manifest 声明施加——模块侧【不写】requireScope。
const manifest = ManifestSchema.parse(
  parseYaml(readFileSync(new URL('./manifest.yaml', import.meta.url), 'utf8')),
)

export default defineModule({
  manifest,
  createRouter: (moduleCtx) => {
    // 必须写泛型：裸 `new Hono()` 得到 `Hono<BlankEnv>`，Env 泛型不变 ⇒ 赋给 `ModuleHono` 报错。
    const r: ModuleHono = new Hono<ModuleVars>()
    // `ModuleContext` 协议上只有 pool；`execute` 是宿主给模块测试用的扩展点，
    // 生产装配下它是 undefined（= 走真仓库）。写显式转型而不是改协议。
    const _ctx: RouteCtx = {
      pool: moduleCtx.pool,
      execute: (moduleCtx as RouteCtx).execute,
      // W2 私有测度的列白名单：测试注入数据面替身；生产不传 ⇒ 域层走 warehousePool()
      warehouse: (moduleCtx as RouteCtx).warehouse,
      // 部门选择器的数据源：宿主注入的只读组织架构（B1：模块不自己查 platform schema）
      addresses: moduleCtx.addresses,
      // 通知端口：指标确认生效的变更通知（spec 2026-11-01 §10.4 D6）。旧宿主/单测 = undefined ⇒ 跳过
      notify: moduleCtx.notify,
      // 用户活跃态（#1333）：管理面标「无活跃所有者」。旧宿主/单测 = undefined ⇒ ownerActive=null
      userStatus: moduleCtx.userStatus,
      // W3 候选升级链（#1401）：读现行 l1_metrics.yml 的仓根缝；生产不传 ⇒ 模块位置解析（镜像内 /app）
      repoRoot: (moduleCtx as RouteCtx).repoRoot,
    }
    // register* 与 manifest.yaml 的 api.internal 必须同一提交对齐（装载期双向核对）
    // 个人 Key 管理已上移宿主（issue #894，正典 §1.5）⇒ 本模块不再有 /keys 路由与声明。
    // T6，T8 收紧写路径：POST/PUT 只收结构化 L2Declaration（SQL 由 domain/semantic-compiler.ts
    // 这个**唯一编译点**生成）；`source='l1'` 的行经 API 只读。端点集合未变 ⇒ 本清单无新声明。
    registerMetrics(r, _ctx)
    registerMetricChanges(r, _ctx) // Wave 5 P0：指标变更单（agent 只提案，决策端点只认会话——spec 2026-11-12 §6/§7）
    registerPrivateMeasures(r, _ctx) // W2：私有测度创建 + 归档读面
    registerVerifiedQuestions(r, _ctx) // W1：已验证问答（列/确认/拒绝）
    registerQuery(r, _ctx) // T6
    registerQueryBatch(r, _ctx) // R4 批量取数
    registerQueryDetail(r, _ctx) // spec 2026-10-21 下钻
    registerBranches(r, _ctx) // #1047 报表页筛选器：门店维读面
    registerMcp(r, _ctx) // T8：MCP 全量读面（直连客户端；legacy + 分析师 + 静态）
    registerMcpRead(r, _ctx) // agent 能力网关：/mcp-read（data:read，只读工具）
    registerMcpCurated(r, _ctx) // agent 能力网关：/mcp-curated（data:query，13+query_detail，无 legacy）
    registerToolbox(r, _ctx) // Wave 2：registry 的 HTTP 薄封装（通道 A/C 共享面，#985）
    registerMcpManage(r, _ctx) // MCP 写面（本租户口径的定义；#486）
    registerChat(r, _ctx) // T9
    registerReports(r, _ctx) // #150 T7：Metabase 报表 facade
    registerSystemMap(r, _ctx) // W5 Task 4：数据体系地图（只读单文件 HTML，#1455）
    registerObservability(r, _ctx) // 运行观测（调度/体检/湖/对账；只读，#2681）
    registerScopes(r, _ctx) // 数据范围 scope 管理面（spec 2026-11-10 §5.5；#1901）
    registerMonitors(r, _ctx) // Wave 7 V1：业务监控（missing/stale + 影子期；#2278）
    registerStoreProfiles(r, _ctx) // #2924：门店画像（门店级品牌 + 等级；data:store）
    // 启动期一次性告警：DATA_SCOPE_MODE 拼错会静默回落 off（= 一条都不裁）
    warnIfScopeModeUnrecognized(process.env)
    return r
  },
  // 模块端口（约束 14）：原 `resolvePatKey` 已随 PAT 密钥表上移宿主（issue #894）退役；
  // F0 起新增 `getMetricRef`（目标件发布校验的只读事实，goals 不直读 data schema，B1）。
  createPorts: ({ pool }) => createDataPorts({ pool }),
})
