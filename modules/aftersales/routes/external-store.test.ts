// external-store.test.ts — 独立账套客户登记为售后提报主体（外部客户门店，#3313）。
//
// 设计：docs/superpowers/specs/2026-12-18-aftersales-external-customer-store-design.md
// 外部客户 = 3120 的批发客户，不是 3120/64188 的分支机构 ⇒ 门店维里没有它。登记进
// `data.client_store_override`（store_code 不在门店维 + 带 store_name）后，售后这一整条链路
// 都要把它当「门店」对待：搜得到、登记得了、挂得上批发出库单。
// 这里种的是**发布后的终态**（对照表行 + 取价面里的 WO 行），不测发布脚本本身。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import mod from '../index'
import { applyMigrations, buildTestApp, ensureDimTables, makeIdentity } from '../test-util'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip

const ORG = 'test-aftersales-external-store'
/** 外部客户：登记名「腾冲1店」，编码 = X + 客户号（真实形状：X003120990000250） */
const EXT = { clientFid: 'CFID-1', code: 'XCFID-1', name: '腾冲1店' }
const WO = 'WO3120992612160001'

describePg('外部客户门店（#3313）', () => {
  const pool = new Pool({ connectionString: dbUrl })
  const manage = buildTestApp(mod, makeIdentity({ orgId: ORG, scopes: ['aftersales:manage'] }), { pool })
  const guest = buildTestApp(
    mod, makeIdentity({ orgId: ORG, userId: 'openid-alice', scopes: ['aftersales:guest'] }), { pool })

  beforeAll(async () => {
    await applyMigrations(pool)
    await ensureDimTables(pool)
    for (const t of ['employee_store', 'employee', 'ticket', 'employee_approval']) {
      await pool.query(`delete from aftersales.${t} where org = $1`, [ORG])
    }
    for (const t of ['dim_branch', 'dim_item', 'dim_settlement_order_line', 'client_store_override']) {
      await pool.query(`delete from data.${t} where org = $1`, [ORG])
    }
    await pool.query(
      `insert into data.dim_branch(org, code, name, enable, source_book, snapshot)
       values ($1, 'B01', '门店一', true, '3120', current_date)`, [ORG])
    await pool.query(
      `insert into data.dim_item(org, item_code, name, sale_cease, source_book, snapshot)
       values ($1, 'I001', '苹果', false, '3120', current_date)`, [ORG])
    // 外部客户登记行（终态形状：store_name 非空 + 默认 enable）
    await pool.query(
      `insert into data.client_store_override(org, client_fid, store_code, store_name)
       values ($1, $2, $3, $4)`, [ORG, EXT.clientFid, EXT.code, EXT.name])
    // 它的批发出库单（发布后进取价面：store_code = 外部客户编码，store_name 为空无人消费）
    await pool.query(
      `insert into data.dim_settlement_order_line(
         org, source, store_code, order_no, order_bizday, order_time, item_code, item_name,
         lot_no, item_unit, line_key, quantity, money, price_minor)
       values ($1, 'wholesale', $2, $3, current_date - 1, '2026-12-16 16:48:00', 'I001', '苹果',
               '', '箱', '1', 10, 990, 99)`, [ORG, EXT.code, WO])
    // alice：普通门店 + 外部客户两家
    const alice = await pool.query<{ id: string }>(
      `insert into aftersales.employee(org, name, phone, open_id, approve_status)
       values ($1, 'alice', '13800000001', 'openid-alice', 'approved') returning id`, [ORG])
    await pool.query(
      `insert into aftersales.employee_store(org, employee_id, store_code) values ($1, $2, 'B01'), ($1, $2, $3)`,
      [ORG, alice.rows[0]!.id, EXT.code])
  })

  afterAll(async () => {
    for (const t of ['employee_store', 'employee', 'ticket', 'employee_approval']) {
      await pool.query(`delete from aftersales.${t} where org = $1`, [ORG])
    }
    for (const t of ['dim_branch', 'dim_item', 'dim_settlement_order_line', 'client_store_override']) {
      await pool.query(`delete from data.${t} where org = $1`, [ORG])
    }
    expect(pool.ended, '池在本 afterAll 之前已被 end——有别的钩子提前收摊').toBe(false)
    await pool.end().catch(() => {})
  })

  it('★ 登记页按名字精确搜索能搜到外部客户（此前门店维里没有 ⇒ 搜不到）', async () => {
    const res = await guest.request(`/guest/stores?q=${encodeURIComponent(EXT.name)}&exact=1`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: { code: string; name: string }[] }
    expect(body.items).toEqual([{ code: EXT.code, name: EXT.name, enable: true, address: null, phone: null }])
  })

  it('按编码批量取门店：外部客户编码解析得出登记名（移动端门店名不退化成裸编码）', async () => {
    const res = await guest.request(`/guest/stores?codes=${EXT.code}&size=100`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: { code: string; name: string }[] }
    expect(body.items.map((x) => [x.code, x.name])).toEqual([[EXT.code, EXT.name]])
  })

  it('员工登记 / 修改信息可以挂外部客户门店', async () => {
    const res = await guest.request('/guest/employee-approvals', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'alice', phone: '13900000001', storeCodes: ['B01', EXT.code] }),
    })
    expect(res.status).toBe(201)
  })

  it('后台新建员工可以挂外部客户门店，门店链落它的编码', async () => {
    const res = await manage.request('/employees', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '外部客户店员', storeCodes: [EXT.code] }),
    })
    expect(res.status).toBe(201)
    const { id } = (await res.json()) as { id: number }
    const stores = await pool.query<{ store_code: string }>(
      'select store_code from aftersales.employee_store where org = $1 and employee_id = $2', [ORG, id])
    expect(stores.rows.map((r) => r.store_code)).toEqual([EXT.code])
  })

  it('★ 提单：门店 = 外部客户、挂它的批发出库单 ⇒ 201，票面记登记名、金额按 WO 价', async () => {
    // 先选单：访客按外部客户门店能列出它的批发出库单
    const orders = (await (await guest.request(
      `/guest/settlement-orders?storeCode=${EXT.code}`)).json()) as { orders: { orderNo: string; lines: unknown[] }[] }
    expect(orders.orders.map((o) => [o.orderNo, o.lines.length])).toEqual([[WO, 1]])

    const res = await guest.request('/guest/tickets', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientRequestId: 'ext-1', storeCode: EXT.code, itemCode: 'I001', orderNo: WO, lineKey: '1',
        damageQuantity: 2, remark: '到货破损',
      }),
    })
    expect(res.status).toBe(201)
    const { id } = (await res.json()) as { id: number }
    const row = await pool.query(
      `select store_code, store_name, settlement_source, settlement_order_no, settlement_price_minor,
              round(damage_quantity * coalesce(settlement_price_minor, basic_unit_price_minor))::bigint
                as damage_amount_minor,
              brand_code, store_level_code, store_affiliation
         from aftersales.ticket where org = $1 and id = $2`, [ORG, id])
    expect(row.rows[0]).toEqual({
      store_code: EXT.code, store_name: EXT.name,
      settlement_source: 'wholesale', settlement_order_no: WO,
      settlement_price_minor: '99', damage_amount_minor: '198',
      // 没有门店画像 ⇒ 品牌「未分类」、等级「未分级」（fail-open，不阻断）
      brand_code: '', store_level_code: '',
      store_affiliation: 'matched',
    })
  })

  it('后台门店列表：外部客户行 kind=external、带登记名；门店行 kind=branch', async () => {
    const res = await manage.request(`/stores?q=${encodeURIComponent('店')}&size=100`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: { code: string; name: string; kind: string }[] }
    expect(body.items.map((x) => [x.code, x.name, x.kind]).sort()).toEqual([
      ['B01', '门店一', 'branch'],
      [EXT.code, EXT.name, 'external'],
    ])
  })
})
