// settlement-orders.ts — 管理端「订单」读面（#3317）：采集到的结算单（取价面）按单列表 + 明细。
//
// 数据源 = `data.dim_settlement_order_line`（售后 manifest 已声明只读依赖；移动端选单页是同一张面）。
// 只读：不写库、不触发采集/发布。两个端点共用 scope `aftersales:manage`（与工单页同一档）。
//
// 性能（2026-12-18 生产 EXPLAIN 实测，面 1,277,363 行；近 30 天 37,106 行 / 7,489 单）：
//   · 单号前缀 → 主键 `(org, order_no, item_code, line_key)` 范围条件（`>= q AND < q || '~'`；
//     `LIKE 'q%'` 在库默认 en_US.utf8 排序规则下只进 Filter，不走索引条件）；
//   · 业务日期 → `data_dim_settlement_order_line_org_day_idx (org, order_bizday)`；
//   · 全史无日期过滤的聚合会扫 1.27M 行——API 允许（界面默认近 30 天），不在这里夹死日期。
import type { Paged, SettlementOrderDetail, SettlementOrderLine, SettlementOrderSummary } from '../api-types'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, parsePageParam } from './context'
import type { ModuleHono, RouteCtx } from './context'
import { escapeLike, isDateOnly } from './ticket-query'

const SOURCES = ['transfer', 'wholesale'] as const
type Source = (typeof SOURCES)[number]
/** 详情路径的单号形状：MO/WO + 至少 6 位数字（与提单 `orderNo` 校验同形） */
const ORDER_NO_RE = /^(MO|WO)[0-9]{6,}$/
/** 关键字是「单号前缀」的形状：MO/WO + 0..n 位数字（大小写不敏感） */
const ORDER_PREFIX_RE = /^(MO|WO)[0-9]*$/i

export interface OrderListQuery {
  q: string
  source: '' | Source
  storeCode: string
  from: string
  to: string
}

export type ParsedOrderListQuery =
  | { ok: true; query: OrderListQuery }
  | { ok: false; error: 'INVALID_SOURCE' | 'INVALID_DATE' }

/** 读并校验列表查询参数；非法值返回错误码（不静默当「不过滤」，与 /tickets 同一口径）。 */
export function parseOrderListQuery(get: (name: string) => string | undefined): ParsedOrderListQuery {
  const q = (get('q') ?? '').trim()
  const source = (get('source') ?? '').trim()
  const storeCode = (get('storeCode') ?? '').trim()
  const from = (get('from') ?? '').trim()
  const to = (get('to') ?? '').trim()
  if (source !== '' && !(SOURCES as readonly string[]).includes(source)) {
    return { ok: false, error: 'INVALID_SOURCE' }
  }
  if (from !== '' && !isDateOnly(from)) return { ok: false, error: 'INVALID_DATE' }
  if (to !== '' && !isDateOnly(to)) return { ok: false, error: 'INVALID_DATE' }
  return { ok: true, query: { q, source: source as '' | Source, storeCode, from, to } }
}

/** 拼 where（别名 `l` = `data.dim_settlement_order_line`）。参数从 $2 起（$1 恒 org）。 */
export function orderWhere(org: string, f: OrderListQuery): { sql: string; params: unknown[] } {
  const where = ['l.org = $1']
  const params: unknown[] = [org]
  if (f.q !== '') {
    if (ORDER_PREFIX_RE.test(f.q)) {
      // 单号前缀：值只可能是 MO/WO + 数字（正则已挡通配符），LIKE 前缀直接拼。
      // 计划：主键 Index Only Scan（Index Cond = org，前缀在 Filter）——全史约 0.4s（生产实测）；
      // ⚠️ 不要用 `order_no < q || '~'` 做上界：库排序规则 en_US.utf8 下 '~' 的权重让上界失效
      //    （实测把合法单号全过滤掉）。
      params.push(f.q.toUpperCase())
      where.push(`l.order_no like $${params.length} || '%'`)
    } else {
      params.push(escapeLike(f.q))
      const p = `$${params.length}`
      where.push(`(l.item_code ilike ${p} || '%' or l.item_name ilike '%' || ${p} || '%')`)
    }
  }
  if (f.source !== '') {
    params.push(f.source)
    where.push(`l.source = $${params.length}`)
  }
  if (f.storeCode !== '') {
    params.push(f.storeCode)
    where.push(`l.store_code = $${params.length}`)
  }
  if (f.from !== '') {
    params.push(f.from)
    where.push(`l.order_bizday >= $${params.length}::date`)
  }
  if (f.to !== '') {
    params.push(f.to)
    where.push(`l.order_bizday <= $${params.length}::date`)
  }
  return { sql: where.join(' and '), params }
}

const numOrNull = (v: unknown): number | null =>
  (v === null || v === undefined ? null : Number(v))

interface SummaryRow {
  order_no: string
  source: string
  store_code: string
  store_name: string | null
  bizday: string
  create_time: string | null
  out_time: string | null
  line_count: number | string
  quantity: string | null
  amount_minor: string | null
}

function toSummary(r: SummaryRow): SettlementOrderSummary {
  return {
    orderNo: String(r.order_no),
    source: r.source === 'wholesale' ? 'wholesale' : 'transfer',
    storeCode: String(r.store_code),
    // 门店名优先级：v_aftersales_store（外部客户有登记名）> 面里的 store_name > 编码
    storeName: String(r.store_name ?? r.store_code),
    bizday: String(r.bizday),
    createTime: r.create_time === null ? null : String(r.create_time),
    outTime: r.out_time === null ? null : String(r.out_time),
    lineCount: Number(r.line_count),
    quantity: numOrNull(r.quantity),
    amountMinor: numOrNull(r.amount_minor),
  }
}

interface DetailRow {
  order_no: string
  source: string
  store_code: string
  store_name: string | null
  bizday: string
  create_time: string | null
  out_time: string | null
  item_code: string
  item_name: string | null
  lot_no: string | null
  item_unit: string | null
  line_key: string
  quantity: string | null
  price_minor: string
  amount_minor: string | null
}

function sumOrNull(values: Array<number | null>): number | null {
  let n = 0
  let any = false
  for (const v of values) {
    if (v === null) continue
    any = true
    n += v
  }
  return any ? n : null
}

export function registerSettlementOrders(r: ModuleHono, ctx: RouteCtx): void {
  // GET /settlement-orders —— 管理端「订单」列表（按单聚合，一单一页）
  r.get('/settlement-orders', async (c) => {
    const org = c.get('identity').orgId
    const parsed = parseOrderListQuery((k) => c.req.query(k))
    if (!parsed.ok) return c.json({ error: parsed.error }, 400)
    const page = parsePageParam(c.req.query('page'), 1, Number.MAX_SAFE_INTEGER)
    const size = parsePageParam(c.req.query('size'), DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    const { sql: where, params } = orderWhere(org, parsed.query)

    const totalRes = await ctx.pool.query<{ n: number }>(
      `select count(*)::int as n from (
         select 1 from data.dim_settlement_order_line l where ${where} group by l.order_no
       ) x`,
      params,
    )
    const listRes = await ctx.pool.query<SummaryRow>(
      `select l.order_no,
              max(l.source) as source,
              max(l.store_code) as store_code,
              coalesce(max(nullif(s.name, '')), max(nullif(l.store_name, '')), max(l.store_code)) as store_name,
              min(l.order_bizday)::text as bizday,
              max(l.order_time) as create_time,
              max(l.order_out_time) as out_time,
              count(*)::int as line_count,
              sum(l.quantity) as quantity,
              round(sum(l.money) * 100)::bigint as amount_minor
         from data.dim_settlement_order_line l
         left join data.v_aftersales_store s on s.org = l.org and s.code = l.store_code
        where ${where}
        group by l.order_no
        order by min(l.order_bizday) desc, l.order_no desc
        limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, size, (page - 1) * size],
    )
    const body: Paged<SettlementOrderSummary> = {
      items: listRes.rows.map(toSummary),
      total: totalRes.rows[0]?.n ?? 0,
      page,
      size,
    }
    return c.json(body)
  })

  // GET /settlement-orders/:orderNo —— 单张结算单：摘要 + 明细行（商品 × 批次）
  r.get('/settlement-orders/:orderNo', async (c) => {
    const org = c.get('identity').orgId
    const orderNo = c.req.param('orderNo')
    if (!ORDER_NO_RE.test(orderNo)) return c.json({ error: 'INVALID_ORDER_NO' }, 400)

    const res = await ctx.pool.query<DetailRow>(
      `select l.order_no, l.source, l.store_code,
              coalesce(nullif(s.name, ''), nullif(l.store_name, ''), l.store_code) as store_name,
              l.order_bizday::text as bizday, l.order_time as create_time, l.order_out_time as out_time,
              l.item_code, l.item_name, l.lot_no, l.item_unit, l.line_key, l.quantity,
              l.price_minor, round(l.money * 100)::bigint as amount_minor
         from data.dim_settlement_order_line l
         left join data.v_aftersales_store s on s.org = l.org and s.code = l.store_code
        where l.org = $1 and l.order_no = $2
        order by l.item_code, l.lot_no, l.line_key`,
      [org, orderNo],
    )
    const rows = res.rows
    if (rows.length === 0) return c.json({ error: 'NOT_FOUND' }, 404)
    const first = rows[0]!

    const lines: SettlementOrderLine[] = rows.map((row) => ({
      itemCode: String(row.item_code),
      itemName: row.item_name === null ? null : String(row.item_name),
      lotNo: row.lot_no === null ? '' : String(row.lot_no),
      lineKey: String(row.line_key),
      unitName: row.item_unit === null ? null : String(row.item_unit),
      quantity: numOrNull(row.quantity),
      priceMinor: Number(row.price_minor),
      amountMinor: numOrNull(row.amount_minor),
    }))
    const detail: SettlementOrderDetail = {
      orderNo: String(first.order_no),
      source: first.source === 'wholesale' ? 'wholesale' : 'transfer',
      storeCode: String(first.store_code),
      storeName: String(first.store_name ?? first.store_code),
      bizday: String(first.bizday),
      createTime: rows.map((x) => x.create_time).find((v) => v !== null) ?? null,
      outTime: rows.map((x) => x.out_time).find((v) => v !== null) ?? null,
      lineCount: rows.length,
      quantity: sumOrNull(rows.map((x) => numOrNull(x.quantity))),
      amountMinor: sumOrNull(rows.map((x) => numOrNull(x.amount_minor))),
      lines,
    }
    return c.json(detail)
  })
}
