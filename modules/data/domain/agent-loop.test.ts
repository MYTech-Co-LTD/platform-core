// agent-loop.test.ts — 通道 A 的 LLM 编排测试。
// 真模型不在单测面：ChatModel 一律注入**脚本化的假实现**（brief Step 1 的口径），
// 断言三件事：① 事件流形状（activity/final，到 MAX_AGENT_TURNS 收尾不抛错）；
// ② 送进模型的历史形状（#28 判别式、拒绝 reason 原样回放）；
// ③ 上下文卫生（dkq_ / DATA_LLM_* 的值绝不进 messages——约束 5）。
import { afterAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { applyMigrations } from '../test-util'
import { upsertL1Metric, upsertMetric } from './metric-store'
import type { L1MetricDef } from './metric-store'
import type { MetricDef, Requester } from './authz'
import type { ChatMessage, ChatModel, ChatTurn, ToolSpec } from './llm'
import { MAX_AGENT_TURNS, runAgentLoop, TOOLS, toolsFor } from './agent-loop'
import { ANALYST_TOOLS } from './toolbox/registry'
import { GUIDE_INVARIANTS } from './toolbox/guide'
import type { SqlExecutor } from './query-service'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip
/** 隔离键（text，值 = 该租户的 Casdoor org）——与 metrics/query/keys/mcp 各文件互不相同。 */
const ORG = 'org-t9-agent'
/** 本文件的 L1 夹具 id 前缀（平台桶 `org='platform'` 跨文件共用 ⇒ 清理只按前缀删）。 */
const L1_PREFIX = 't9d:'

/**
 * `AgentDeps.adoptedSources` 在本文件一律空集（计划 5）：夹具全部经 `upsertMetric` 落库，
 * 即 **L2 行**（`sourceSystem: null`）——L2 行不受源维度裁剪影响，故「接了哪些源」与
 * 本文件验的编排语义正交。源的裁剪语义另有专测（`authz.test.ts` 的三态 +
 * `catalog-consumers.test.ts` 的四条面）。
 */
const NO_SOURCES = new Set<string>()

const SALES_DAILY: MetricDef = {
  id: 'sales_daily', title: '销售日明细', description: '按日汇总的销售明细',
  requiredScope: null, subjectColumn: 'org',
  selectSql: 'SELECT org, day, revenue FROM marts.mart_sales_daily',
  groupBy: '',
  params: { day_from: { column: 'day', type: 'date', required: true } },
}
const FINANCE_MRR: MetricDef = {
  id: 'finance_mrr', title: '财务月度经常性收入', description: '',
  requiredScope: 'data:finance', subjectColumn: 'org',
  selectSql: 'SELECT org, mrr FROM marts.mart_finance_mrr',
  groupBy: '', params: {},
}
/**
 * 带下钻绑定的夹具（绑定形状与 drill.test.ts 的 DRILL 同形）：query_detail 要真走到下钻 SQL。
 * ⚠️ 只能走 **L1 平台行**（upsertL1Metric）：`upsertMetric`（L2 写面）**刻意不写下钻三列**
 * ——L2 声明面没有 compose/dimensions/detail 输入，「L2 不支持下钻」由存储形状涌现。
 * L1 行带源维度 ⇒ 可见性要求 adoptedSources 含 `lemeng`（query.test.ts 同款：`['lemeng']`
 * 扮演「宿主投影：已接入该源」）；平台桶跨文件共用 ⇒ id 带前缀、afterAll 按前缀清。
 */
const DRILL_NET: L1MetricDef = {
  id: `${L1_PREFIX}drill_net_sales`, title: '净销售额·agent-loop', description: '带明细下钻的销售指标',
  requiredScope: null, subjectColumn: 'org',
  selectSql: 'SELECT org, system_book, bizday, sum(net) AS value FROM fct_t GROUP BY system_book, bizday',
  groupBy: 'system_book, bizday',
  params: { bizday: { column: 'bizday', type: 'date_range' } },
  sourceSystem: 'lemeng',
  slaDays: 1, freshnessRelations: [], masks: null,
  drill: {
    expr: '(sale_amount@order - return_amount@line)',
    dims: ['system_book', 'bizday', 'branch_num', 'order_no'],
    relation: 'vw_t',
    filter: "state = 'FINISHED'",
  },
}

/** 会话通道的请求者：只有 data:query（finance_mrr 挂 data:finance ⇒ 未授权）。 */
function sessionRequester(): Requester {
  const scopes = ['data:query']
  return {
    userId: 'u-t9', orgId: ORG, channel: 'session', keyId: null,
    scopes, hasScope: (code) => scopes.includes(code),
  }
}

/**
 * 假 ChatModel：按脚本逐轮回话（脚本用尽还继续问 ⇒ 永远回最后一项——服务「不收敛」用例）。
 * **逐字快照**每轮收到的 messages 与 tools（引用会被 loop 后续 push 改掉，必须拷贝）。
 */
class FakeChatModel implements ChatModel {
  readonly calls: { messages: ChatMessage[]; tools: ToolSpec[] }[] = []
  constructor(private readonly script: ChatTurn[]) {}
  async complete(messages: ChatMessage[], tools: ToolSpec[]): Promise<ChatTurn> {
    this.calls.push({ messages: structuredClone(messages), tools: structuredClone(tools) })
    return structuredClone(this.script[Math.min(this.calls.length - 1, this.script.length - 1)])
  }
}

/** 跑完整个 loop 收事件（生成器要消费完才有「末事件」）。 */
async function collect(gen: AsyncGenerator<unknown>): Promise<unknown[]> {
  const out: unknown[] = []
  for await (const ev of gen) out.push(ev)
  return out
}

describePg('runAgentLoop（需要 DATABASE_URL）', () => {
  const pool = new Pool({ connectionString: dbUrl })

  afterAll(async () => {
    expect(pool.ended, '池在本 afterAll 之前已被 end').toBe(false)
    await pool.query('delete from data.query_audit where org = $1', [ORG]).catch(() => {})
    await pool.query('delete from data.metrics where org = $1', [ORG]).catch(() => {})
    // 平台桶跨文件共用 ⇒ 只删本文件前缀的那些（别 `where org='platform'`，会删掉并行兄弟的夹具）
    await pool.query('delete from data.metrics where org = $1 and id like $2', ['platform', `${L1_PREFIX}%`])
      .catch(() => {})
    await pool.query('delete from data.query_keys where org = $1', [ORG]).catch(() => {})
    await pool.end().catch(() => {})
  })

  async function seed() {
    await applyMigrations(pool)
    await upsertMetric(pool, ORG, SALES_DAILY, 'fixture')
    await upsertMetric(pool, ORG, FINANCE_MRR, 'fixture')
  }

  /** 供 query_metric 用的假执行器：只认 sales_daily 的形状，另记下收到的 SQL 供断言。 */
  function fakeExecute(log: string[] = []) {
    return async (sql: string) => {
      log.push(sql)
      return { columns: ['day', 'revenue'], rows: [['2026-09-01', 42]] }
    }
  }

  it('先 list_metrics 再 query_metric → 事件流 = 两条 activity + 末事件 final（带表）', async () => {
    await seed()
    const model = new FakeChatModel([
      { content: '', toolCalls: [{ id: 'c1', name: 'list_metrics', arguments: {} }] },
      { content: '', toolCalls: [{ id: 'c2', name: 'query_metric', arguments: { metricId: 'sales_daily', args: { day_from: '2026-09-01' } } }] },
      { content: '2026-09-01 的收入是 42。', toolCalls: [] },
    ])
    const events = await collect(
      runAgentLoop({ pool, org: ORG, execute: fakeExecute(), adoptedSources: NO_SOURCES }, sessionRequester(), model, '上个月销售额'),
    )
    expect(events).toHaveLength(3)
    expect(events[0]).toMatchObject({ type: 'activity', tool: 'list_metrics' })
    expect(events[1]).toMatchObject({ type: 'activity', tool: 'query_metric', detail: '查询指标 sales_daily' })
    expect(events[2]).toMatchObject({
      type: 'final', text: '2026-09-01 的收入是 42。',
      table: { columns: ['day', 'revenue'], rows: [['2026-09-01', 42]] },
    })
    expect(model.calls).toHaveLength(3)
  })

  it('#28 判别式：list_metrics 的工具结果带 status:"metrics"，query 的带 status:"ok"（历史形状完整）', async () => {
    await seed()
    const model = new FakeChatModel([
      { content: '', toolCalls: [{ id: 'c1', name: 'list_metrics', arguments: {} }] },
      { content: '', toolCalls: [{ id: 'c2', name: 'query_metric', arguments: { metricId: 'sales_daily', args: { day_from: '2026-09-01' } } }] },
      { content: '答完了', toolCalls: [] },
    ])
    await collect(runAgentLoop({ pool, org: ORG, execute: fakeExecute(), adoptedSources: NO_SOURCES }, sessionRequester(), model, 'q'))
    // 第二轮：应看到 c1 的 tool 消息，content 是带 status:'metrics' 的 JSON
    const round2Tool = model.calls[1]!.messages.find((m) => m.role === 'tool')
    expect(round2Tool?.toolCallId).toBe('c1')
    const listed = JSON.parse(round2Tool!.content) as {
      status: string; metrics: { id: string; params?: Record<string, unknown>; certified?: string }[]
    }
    expect(listed.status).toBe('metrics')
    expect(listed.metrics.map((m) => m.id)).toContain('sales_daily')
    // 词表裁剪：data:finance 的 finance_mrr 不在给模型的列表里
    expect(listed.metrics.map((m) => m.id)).not.toContain('finance_mrr')
    // 参数面与 HTTP 词表共用投影（spec 2026-10-15 §2.4）：query_metric 让模型「参数键只能取
    // list_metrics 返回的 params 键名」——不给 params 这句话就是空头支票。只投 {type, required}，
    // `column` 是 SQL 内部面不外泄（与 /metrics 响应同口径）。
    const sales = listed.metrics.find((m) => m.id === 'sales_daily')
    expect(sales?.params).toEqual({ day_from: { type: 'date', required: true } })
    // #3086：可信度透出（本夹具是 L2 草稿）——模型据此在两条都命中时优先认证口径。
    expect(sales?.certified).toBe('draft')
    expect(JSON.stringify(sales)).not.toContain('"column"')
    // 第三轮：应看到 c2 的 tool 消息，status:'ok' 且主体回包是钉死的 org
    const round3Tool = model.calls[2]!.messages.find((m) => m.role === 'tool' && m.toolCallId === 'c2')
    const queried = JSON.parse(round3Tool!.content) as { status: string; subject: string }
    expect(queried.status).toBe('ok')
    expect(queried.subject).toBe(ORG)
    // assistant 轮原样回放（含 toolCalls）——少了它模型对不上工具结果
    const assistant = model.calls[1]!.messages.find((m) => m.role === 'assistant')
    expect(assistant?.toolCalls?.[0]?.id).toBe('c1')
  })

  it('不收敛（每轮都只要求工具）→ 恰好 MAX_AGENT_TURNS 轮后收尾 final，不是抛错也不是死循环', async () => {
    await seed()
    const sqlLog: string[] = []
    // 脚本只给一项且带 toolCalls ⇒ FakeChatModel 永远回同一形状（服务「不收敛」）
    const model = new FakeChatModel([
      { content: '', toolCalls: [{ id: 'cx', name: 'query_metric', arguments: { metricId: 'sales_daily', args: { day_from: '2026-09-01' } } }] },
    ])
    const events = await collect(
      runAgentLoop({ pool, org: ORG, execute: fakeExecute(sqlLog), adoptedSources: NO_SOURCES }, sessionRequester(), model, 'q'),
    )
    expect(model.calls).toHaveLength(MAX_AGENT_TURNS)
    expect(events.filter((e) => (e as { type: string }).type === 'activity')).toHaveLength(MAX_AGENT_TURNS)
    const finals = events.filter((e) => (e as { type: string }).type === 'final')
    expect(finals).toHaveLength(1)
    expect((finals[0] as { text: string }).text).toContain('上限')
    // 收尾时把已有结果带上（每轮查询都成功了）
    expect((finals[0] as { table?: unknown }).table).toMatchObject({ columns: ['day', 'revenue'] })
    expect(sqlLog).toHaveLength(MAX_AGENT_TURNS)
  })

  it('模型要 scope 不够的指标（finance_mrr）→ 被裁剪（denied/metric_not_declared），不是 SQL 错误', async () => {
    await seed()
    const sqlLog: string[] = []
    const model = new FakeChatModel([
      { content: '', toolCalls: [{ id: 'c1', name: 'query_metric', arguments: { metricId: 'finance_mrr', args: {} } }] },
      { content: '你没有权限查看该指标。', toolCalls: [] },
    ])
    const events = await collect(
      runAgentLoop({ pool, org: ORG, execute: fakeExecute(sqlLog), adoptedSources: NO_SOURCES }, sessionRequester(), model, 'q'),
    )
    // 拒绝发生在授权核心（裁剪 + authorize）⇒ 根本没到 SQL
    expect(sqlLog).toHaveLength(0)
    const toolMsg = model.calls[1]!.messages.find((m) => m.role === 'tool')
    const denied = JSON.parse(toolMsg!.content) as { status: string; reason: string }
    expect(denied.status).toBe('denied')
    // ★ 计划 5 起是 `metric_not_declared`（此前 `metric_not_authorized`）：runQuery 现在与
    //   `list_metrics` 同款——先经 `visibleMetrics` 裁剪再 authorize，而 `list_metrics` 里
    //   finance_mrr **本来就看不到**（上面第二条用例钉着）。两条路径不一致时，agent 能靠
    //   query_metric 的存在性回包推断出「有个我看不见的指标叫 finance_mrr」——裁剪的价值就漏了。
    expect(denied.reason).toBe('metric_not_declared')
    expect(toolMsg!.content).not.toMatch(/SQL|syntax|error/i)
    expect(events.at(-1)).toMatchObject({ type: 'final', text: '你没有权限查看该指标。' })
  })

  it('约束 5：LLM 上下文（送进 complete 的全部 messages）绝不出现 dkq_ 前缀与 DATA_LLM_* 的值', async () => {
    await seed()
    // 埋哨兵值：PAT 前缀字符串 + 假的环境凭证值。loop 根本不该读它们——本用例是守卫。
    const canary = 'sk-t9-llm-canary-DO-NOT-LEAK'
    process.env.DATA_LLM_API_KEY = canary
    try {
      const model = new FakeChatModel([
        { content: '', toolCalls: [{ id: 'c1', name: 'list_metrics', arguments: {} }] },
        { content: '好了', toolCalls: [] },
      ])
      await collect(runAgentLoop({ pool, org: ORG, adoptedSources: NO_SOURCES }, sessionRequester(), model, 'q'))
      expect(model.calls.length).toBeGreaterThan(0)
      for (const call of model.calls) {
        const dump = JSON.stringify(call.messages)
        expect(dump).not.toContain('dkq_')
        expect(dump).not.toContain(canary)
      }
    } finally {
      delete process.env.DATA_LLM_API_KEY
    }
  })

  it('T2 取舍原样告知：query_metric 的工具描述写明等值语义与「同列参数不要同时传」', async () => {
    await seed()
    const model = new FakeChatModel([{ content: '直接答了', toolCalls: [] }])
    await collect(runAgentLoop({ pool, org: ORG, adoptedSources: NO_SOURCES }, sessionRequester(), model, 'q'))
    const tools = model.calls[0]!.tools
    expect(tools.map((t) => t.name).sort()).toEqual([
      'describe_metric', 'get_freshness', 'list_metrics',
      'query_detail', 'query_metric', 'sample_dimension_values',
    ])
    const spec = tools.find((t) => t.name === 'query_metric')!
    expect(spec.description).toContain('等值')
    expect(spec.description).toContain('同列')
    // 主体不在客户端可指定面：inputSchema 的键里没有 org/subject
    expect(JSON.stringify(spec.inputSchema)).not.toMatch(/"org"|subject/)
  })

  it('query_detail：透传 dimensions/limit 并走 runDetailQuery（与聚合同一授权核心）', async () => {
    await seed()
    await upsertL1Metric(pool, DRILL_NET)
    // ok 路径会碰仓库缝（维度名解析 / data_as_of）：env 先清（drill.test.ts 同款纪律），
    // 不吃同 worker 先跑文件可能留在 process.env 里的 DATA_WAREHOUSE_URL。
    delete process.env.DATA_WAREHOUSE_URL
    const sqlLog: string[] = []
    // 下钻是两条腿：明细 SQL + 同一 where 的 count——假执行器按形状分叉应答（与 drill.test.ts 同法）
    const execute: SqlExecutor = async (sql) => {
      sqlLog.push(sql)
      return /count\(\*\)/.test(sql)
        ? { columns: ['n'], rows: [[15222]] }
        : { columns: ['system_book', 'value'], rows: [['3120', 123.4]] }
    }
    const model = new FakeChatModel([
      { content: '', toolCalls: [{ id: 'c1', name: 'query_detail', arguments: { metricId: DRILL_NET.id, args: { bizday: { from: '2026-10-19', to: '2026-10-20' } }, dimensions: ['system_book'], limit: 10 } }] },
      { content: '3120 账套贡献最大。', toolCalls: [] },
    ])
    const events = await collect(
      // L1 夹具带源维度 ⇒ adoptedSources 必须含 lemeng（源裁剪三态的「已接入」侧）
      runAgentLoop({ pool, org: ORG, execute, adoptedSources: new Set(['lemeng']) }, sessionRequester(), model, '哪个账套贡献最大'),
    )
    expect(events[0]).toMatchObject({ type: 'activity', tool: 'query_detail', detail: `下钻明细 ${DRILL_NET.id}` })
    expect(events.at(-1)).toMatchObject({ type: 'final', table: { columns: ['system_book', 'value'] } })
    // 明细腿：dimensions/limit 原样进 SQL（外层按请求维度上卷 + value 降序）；count 腿是另一条
    const detailSql = sqlLog.find((s) => !/count\(\*\)/.test(s))
    expect(detailSql).toContain('group by system_book order by value desc limit 10')
    // 工具结果原样回给模型：status ok + rowCountTotal 来自 count 腿（不是 rows.length）
    const toolMsg = model.calls[1]!.messages.find((m) => m.role === 'tool')
    const detail = JSON.parse(toolMsg!.content) as { status: string; rowCountTotal: number; dimensions: string[] }
    expect(detail.status).toBe('ok')
    expect(detail.rowCountTotal).toBe(15222)
    expect(detail.dimensions).toEqual(['system_book'])
  })

  it('query_detail 的 total 键被拒（unknown_param:total）——聚合面吃 total，下钻面 fail-closed', async () => {
    await seed()
    await upsertL1Metric(pool, DRILL_NET)
    const sqlLog: string[] = []
    const execute: SqlExecutor = async (sql) => { sqlLog.push(sql); return { columns: ['n'], rows: [[1]] } }
    const model = new FakeChatModel([
      { content: '', toolCalls: [{ id: 'c1', name: 'query_detail', arguments: { metricId: DRILL_NET.id, args: { bizday: { from: '2026-10-19', to: '2026-10-20' }, total: true } } }] },
      { content: '下钻明细没有合计形态。', toolCalls: [] },
    ])
    await collect(
      runAgentLoop({ pool, org: ORG, execute, adoptedSources: new Set(['lemeng']) }, sessionRequester(), model, 'q'),
    )
    // authorize（聚合门）吃掉了 total，下钻自己的 paramFilters(wantTotal=false) 把它当未知键拒
    const toolMsg = model.calls[1]!.messages.find((m) => m.role === 'tool')
    const denied = JSON.parse(toolMsg!.content) as { status: string; reason: string; detail?: string }
    expect(denied.status).toBe('denied')
    expect(denied.reason).toBe('bad_param')
    expect(denied.detail).toBe('unknown_param:total')
    expect(sqlLog, '被拒 ⇒ 从未触达湖').toEqual([])

  })

  // ── Wave 2（ref #985）：registry 子集绑定。三把全只读，实现/文案/schema 同源直取
  // ANALYST_TOOLS（零第二份），执行走 callTool 单点（审计含拒绝/出错）。
  describe('通道 A 绑 registry 子集（Wave 2）', () => {
    it('TOOLS = 既有三把 + describe_metric/sample_dimension_values/get_freshness，且无重名', () => {
      const names = TOOLS.map((t) => t.name)
      expect(names).toEqual(expect.arrayContaining(['list_metrics', 'query_metric', 'query_detail']))
      expect(names).toEqual(expect.arrayContaining(['describe_metric', 'sample_dimension_values', 'get_freshness']))
      expect(new Set(names).size).toBe(names.length) // 重名会让模型对不上工具，装载即测
    })

    it('子集工具的 description/inputSchema 与 registry 同源（不得第二份文案）', () => {
      const meta = ANALYST_TOOLS.find((t) => t.name === 'describe_metric')!
      const spec = TOOLS.find((t) => t.name === 'describe_metric')!
      expect(spec.description).toBe(meta.description)
      expect(spec.inputSchema).toBe(meta.inputSchema)
    })

    it('describe_metric 经 callTool 单点：工具消息回 payload；审计 tool=describe_metric、channel=session', async () => {
      await upsertMetric(pool, ORG, SALES_DAILY, 'fixture')
      const model = new FakeChatModel([
        { content: '', toolCalls: [{ id: 'c1', name: 'describe_metric', arguments: { id: 'sales_daily' } }] },
        { content: 'sales_daily 是销售日明细。', toolCalls: [] },
      ])
      const events = await collect(runAgentLoop(
        { pool, org: ORG, adoptedSources: NO_SOURCES }, sessionRequester(), model, 'sales_daily 是什么口径？'))
      // 工具消息 = payload 原体（status=ok + id/title/definition/grain/params/owner/tier/version）
      const toolMsg = model.calls[1]!.messages.find((m) => m.role === 'tool')!
      const payload = JSON.parse(toolMsg.content) as { status: string; id: string; title: string }
      expect(payload.status).toBe('ok')
      expect(payload.id).toBe('sales_daily')
      expect(payload.title).toBe('销售日明细')
      // 活动事件与最终事件
      expect(events[0]).toMatchObject({ type: 'activity', tool: 'describe_metric', detail: '查指标详情 sales_daily' })
      expect(events.at(-1)).toMatchObject({ type: 'final', text: 'sales_daily 是销售日明细。' })
      // 审计（callTool 单点写入，含 tool 字段）
      const audit = await pool.query(
        "select tool, channel, verdict from data.query_audit where tool = 'describe_metric' order by id desc limit 1")
      expect(audit.rows[0]).toMatchObject({ tool: 'describe_metric', channel: 'session', verdict: 'ok' })
    })

    it('sample_dimension_values 拒绝（维度不在粒度）原样回给模型；不进 lastTable', async () => {
      await upsertMetric(pool, ORG, SALES_DAILY, 'fixture') // groupBy='' ⇒ 任何维度都不在粒度
      const model = new FakeChatModel([
        { content: '', toolCalls: [{ id: 'c1', name: 'sample_dimension_values', arguments: { metricId: 'sales_daily', dimension: 'store' } }] },
        { content: '该维度不存在。', toolCalls: [] },
      ])
      const events = await collect(runAgentLoop(
        { pool, org: ORG, adoptedSources: NO_SOURCES }, sessionRequester(), model, '按门店看看'))
      const toolMsg = model.calls[1]!.messages.find((m) => m.role === 'tool')!
      expect(JSON.parse(toolMsg.content)).toMatchObject({ status: 'denied', reason: 'bad_param' })
      const final = events.at(-1) as { type: string; table?: unknown }
      expect(final.type).toBe('final')
      expect(final.table).toBeUndefined() // toolbox 结果不得顶掉/伪装查询表
    })

    it('get_freshness：activity 文案带 scope；回包不进 lastTable（freshnessLagSeconds 不进事件流）', async () => {
      const fakeWh = (async () => ({
        rows: [['fct_x', '2026-10-20', new Date('2026-10-21T02:10:00+08:00')]],
      })) as unknown as SqlExecutor
      const model = new FakeChatModel([
        { content: '', toolCalls: [{ id: 'c1', name: 'get_freshness', arguments: {} }] },
        { content: '数据截至 2026-10-20。', toolCalls: [] },
      ])
      const events = await collect(runAgentLoop(
        { pool, org: ORG, adoptedSources: NO_SOURCES, execute: fakeWh }, sessionRequester(), model, '数据到几号'))
      expect(events[0]).toMatchObject({ type: 'activity', tool: 'get_freshness', detail: '查新鲜度 全局' })
      expect(events.at(-1)).toMatchObject({ type: 'final', text: '数据截至 2026-10-20。' })
    })

    it('SYSTEM_PROMPT 已含 GUIDE_INVARIANTS 五行（A 通道同源 = 编译期 import）', async () => {
      await upsertMetric(pool, ORG, SALES_DAILY, 'fixture')
      const model = new FakeChatModel([{ content: '好', toolCalls: [] }])
      await collect(runAgentLoop({ pool, org: ORG, adoptedSources: NO_SOURCES }, sessionRequester(), model, 'hi'))
      const system = model.calls[0]!.messages[0]!.content
      for (const line of GUIDE_INVARIANTS) expect(system).toContain(line)
    })
  })
})

// 纯断言（无 DATABASE_URL）：锁 `query_metric` 工具描述的参数契约文案本身。
describe('TOOLS —— query_metric 参数契约（spec 2026-10-15 §2.5 + §8.4）', () => {
  it('T1 描述锁定：参数键只能取 list_metrics 返回值；date_range 传 {from,to}；未声明参数只能空参全量', () => {
    const q = TOOLS.find((t) => t.name === 'query_metric')
    expect(q).toBeDefined()
    const d = q!.description
    expect(d).toContain('list_metrics 返回的该指标 params 键名')
    expect(d).toContain('{"from"')
    expect(d).toContain('空参查全量')
  })

  it('T2 自动合计规则下沉（spec §8.4：flash 级模型的弱引导要靠工具文案兜底）', () => {
    const d = TOOLS.find((t) => t.name === 'query_metric')!.description
    // 可加指标的响应自动带 total 合计值 ⇒ 直接引用，不要自己求和
    expect(d).toContain('total 字段')
    expect(d).toContain('不要自己把行加总')
    // 非可加（比率/去重计数）勿跨行求和
    expect(d).toContain('不要跨行求和')
    // 显式 args.total:true 单行形态保留（#699 的布尔开关语义收窄为「只要总数」）
    expect(d).toContain('args.total:true')
    // 旧布尔标记文案不再出现（spec §8.4：total 字段语义已改为值）
    expect(d).not.toContain('明细与合计互斥')
  })

  it('T3 汇报纪律下沉（spec §10.7.4）：freshness_line 原样单独一行附加 / data_as_of 句并入 / 缺席=未知如实说', () => {
    const d = TOOLS.find((t) => t.name === 'query_metric')!.description
    // 固定展示行（spec §10.7.4）：答案末尾必须**原样**附，单独一行，不混入正文——
    // 服务端预拼的业务大白话，模型不改写不翻译，没有该字段也不许自己编一行。
    expect(d).toContain('freshness_line')
    expect(d).toContain('原样')
    expect(d).toContain('单独一行')
    // data_as_of 句并为该句的一部分（旧「必带数据截止」降为次要说明）
    expect(d).toContain('data_as_of')
    expect(d).toContain('数据截止')
    // 无该字段 = 新鲜度未知，如实说明（不许编）
    expect(d).toContain('新鲜度未知')
    // data_as_of 已是北京时间（UTC+8，spec §10.6）——模型直接引用，不要再自行换算
    expect(d).toContain('北京时间')
    expect(d).toContain('UTC+8')
    // rows 首行（bizday DESC）即最新分区
    expect(d).toContain('最新')
    // 当日数据为部分天，须标注
    expect(d).toContain('部分天')
  })
})

// 纯断言（无 DATABASE_URL）：通道 A 的工具面按 requester 可见性过滤（与 /mcp 同一实现）。
describe('toolsFor —— registry 子集按 visibleAnalystTools 过滤', () => {
  it('缺 scope 的 requester 不丢现有工具（绑定三把 requiredScope 均 null ⇒ 过滤是 no-op）', () => {
    const noScopes: Requester = {
      userId: 'u-none', orgId: ORG, channel: 'session', keyId: null,
      scopes: [], hasScope: () => false,
    }
    expect(toolsFor(noScopes).map((t) => t.name)).toEqual(TOOLS.map((t) => t.name))
  })
  it('legacy 三把恒在（本地工具不受 registry 可见性影响）', () => {
    const noScopes: Requester = {
      userId: 'u-none', orgId: ORG, channel: 'session', keyId: null,
      scopes: [], hasScope: () => false,
    }
    const names = toolsFor(noScopes).map((t) => t.name)
    expect(names).toEqual(expect.arrayContaining(['list_metrics', 'query_metric', 'query_detail']))
  })
})

// 纯断言（无 DATABASE_URL）：锁 query_detail 的工具面位置与 flash 级行为规则文案本身。
describe('TOOLS —— query_detail 工具面（spec 2026-10-21 §2.4）', () => {
  it('第三把工具 query_detail 在面上，行为规则下沉在描述里（flash 级口径）', () => {
    expect(TOOLS.map((t) => t.name)).toEqual([
      'list_metrics', 'query_metric', 'query_detail',
      'describe_metric', 'sample_dimension_values', 'get_freshness',
    ])
    const spec = TOOLS.find((t) => t.name === 'query_detail')!
    const d = spec.description
    // 能力边界：no_detail_binding = 该指标不支持下钻，改用 query_metric、不要重试
    expect(d).toContain('no_detail_binding')
    expect(d).toContain('不要重试')
    // bizday 必传（直读数据湖，范围越大越慢）
    expect(d).toContain('bizday **必传**')
    // rowCountTotal 是「多少行」的唯一权威（不是 rows 长度、不是样本即全量）
    expect(d).toContain('rowCountTotal')
    expect(d).toContain('不要拿 rows 长度')
    // 两只时钟：clock_note 原样转述；scope_line 有则单独一行附末尾
    expect(d).toContain('clock_note')
    expect(d).toContain('原样转述')
    expect(d).toContain('scope_line')
    // 条件列缺席 = 未授权（spec 2026-10-22 §2.3/§2.7）：别把「没权限看」答成「没有数据」
    expect(d).toContain('未授权')
    // 主体不在客户端可指定面：required 只有 metricId，schema 无 org/subject
    expect(spec.inputSchema.required).toEqual(['metricId'])
    expect(JSON.stringify(spec.inputSchema)).not.toMatch(/"org"|subject/)
  })
})
