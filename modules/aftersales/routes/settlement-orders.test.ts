// settlement-orders.test.ts — 管理端「订单」页的两个只读端点（#3317）：
//   GET /settlement-orders       按单聚合列表（筛选/分页）
//   GET /settlement-orders/:no   摘要 + 批次商品明细行
// 数据源 = 取价面 `data.dim_settlement_order_line`；门店名显示优先 `data.v_aftersales_store`（外部客户有登记名）。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import mod from '../index'
import type { Paged, SettlementOrderDetail, SettlementOrderSummary } from '../api-types'
import { applyMigrations, buildTestApp, ensureDimTables, makeIdentity } from '../test-util'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip

const ORG = 'test-aftersales-orders'
const OTHER_ORG = 'test-aftersales-orders-other'
const EXT = { fid: 'CFID-1', code: 'XCFID-1', name: '腾冲1店' }

describePg('管理端订单读面（#3317）', () => {
  const pool = new Pool({ connectionString: dbUrl })
  const app = buildTestApp(mod, makeIdentity({ orgId: ORG, scopes: ['aftersales:manage'] }), { pool })

  const face = (over: Partial<Record<string, unknown>>) => ({
    org: ORG, source: 'transfer', store_code: 'S01', store_name: '一号店',
    order_no: 'MO3120992612160001', order_bizday: '2026-12-16', order_time: '2026-12-16 16:26:13',
    order_out_time: '2026-12-16 16:48:26', item_code: 'I001', item_name: '苹果',
    lot_no: 'L1', item_unit: '箱', line_key: '0', quantity: 32, money: 1160, price_minor: 3625,
    ...over,
  })

  beforeAll(async () => {
    await applyMigrations(pool)
    await ensureDimTables(pool)
    for (const t of ['dim_settlement_order_line', 'dim_branch', 'client_store_override']) {
      await pool.query(`delete from data.${t} where org = any($1::text[])`, [[ORG, OTHER_ORG]])
    }
    await pool.query(
      `insert into data.dim_branch(org, code, name, enable, source_book, snapshot)
       values ($1, 'S01', '一号店', true, '3120', current_date)`, [ORG])
    // 外部客户：门店维里没有，靠对照表的 store_name 进 v_aftersales_store
    await pool.query(
      `insert into data.client_store_override(org, client_fid, store_code, store_name)
       values ($1, $2, $3, $4)`, [ORG, EXT.fid, EXT.code, EXT.name])

    // MO1：两行（两个商品 / 两个批次）⇒ 应聚合成一张单
    await pool.query(
      `insert into data.dim_settlement_order_line(org, source, store_code, store_name, order_no, order_bizday,
         order_time, order_out_time, item_code, item_name, lot_no, item_unit, line_key, quantity, money, price_minor)
       values ($1,'transfer','S01','一号店','MO3120992612160001',date '2026-12-16','2026-12-16 16:26:13','2026-12-16 16:48:26',
               'I001','苹果','L1','箱','0',32,1160,3625),
              ($1,'transfer','S01','一号店','MO3120992612160001',date '2026-12-16','2026-12-16 16:26:13','2026-12-16 16:48:26',
               'I002','梨','L2','箱','0',5,30,600)`, [ORG])
    // MO2：另一天
    await pool.query(
      `insert into data.dim_settlement_order_line(org, source, store_code, store_name, order_no, order_bizday,
         order_time, order_out_time, item_code, item_name, lot_no, item_unit, line_key, quantity, money, price_minor)
       values ($1,'transfer','S01','一号店','MO3120992612170002',date '2026-12-17','2026-12-17 08:00:00','2026-12-17 09:00:00',
               'I001','苹果','','箱','0',10,50,500)`, [ORG])
    // WO1：外部客户（面里 store_name 空，显示名靠 v_aftersales_store）
    await pool.query(
      `insert into data.dim_settlement_order_line(org, source, store_code, store_name, order_no, order_bizday,
         order_time, order_out_time, item_code, item_name, lot_no, item_unit, line_key, quantity, money, price_minor)
       values ($1,'wholesale',$2,'','WO3120992612160001',date '2026-12-16','2026-12-16 10:00:00','2026-12-16 10:05:00',
               'I002','梨','','箱','1',5,6,120)`, [ORG, EXT.code])
    // 别的租户的行：任何一个端点都不该看见
    await pool.query(
      `insert into data.dim_settlement_order_line(org, source, store_code, store_name, order_no, order_bizday,
         order_time, order_out_time, item_code, item_name, lot_no, item_unit, line_key, quantity, money, price_minor)
       values ($1,'transfer','S01','一号店','MO3120992612169999',date '2026-12-16','2026-12-16 16:26:13','2026-12-16 16:48:26',
               'I001','苹果','L1','箱','0',1,10,100)`, [OTHER_ORG])
  })

  afterAll(async () => {
    for (const t of ['dim_settlement_order_line', 'dim_branch', 'client_store_override']) {
      await pool.query(`delete from data.${t} where org = any($1::text[])`, [[ORG, OTHER_ORG]])
    }
    expect(pool.ended, '池在本 afterAll 之前已被 end——有别的钩子提前收摊').toBe(false)
    await pool.end().catch(() => {})
  })

  const list = async (qs = '') => {
    const res = await app.request(`/settlement-orders${qs ? `?${qs}` : ''}`)
    expect(res.status, qs).toBe(200)
    return (await res.json()) as Paged<SettlementOrderSummary>
  }
  const en = encodeURIComponent

  it('列表按单聚合：多行合并为一行，金额/数量/行数/门店名/出库时间正确；按业务日倒序、同日单号倒序', async () => {
    const body = await list()
    expect(body.total).toBe(3)
    expect(body.items.map((x) => x.orderNo)).toEqual([
      'MO3120992612170002', // 12-17
      'WO3120992612160001', // 12-16，WO > MO
      'MO3120992612160001',
    ])
    const mo1 = body.items.find((x) => x.orderNo === 'MO3120992612160001')!
    expect(mo1).toEqual({
      orderNo: 'MO3120992612160001', source: 'transfer', storeCode: 'S01', storeName: '一号店',
      bizday: '2026-12-16', createTime: '2026-12-16 16:26:13', outTime: '2026-12-16 16:48:26',
      lineCount: 2, quantity: 37, amountMinor: 119000,
    })
    // 外部客户：store_name 为空 ⇒ 取 v_aftersales_store 的登记名
    const wo1 = body.items.find((x) => x.orderNo === 'WO3120992612160001')!
    expect(wo1).toMatchObject({
      source: 'wholesale', storeCode: EXT.code, storeName: EXT.name,
      lineCount: 1, quantity: 5, amountMinor: 600,
    })
    // 别的租户的工单不出现
    expect(body.items.some((x) => x.orderNo === 'MO3120992612169999')).toBe(false)
  })

  it('q：形如 MO/WO+数字 ⇒ 单号前缀（大小写不敏感，走主键范围）；不是 ⇒ 商品编码/名称', async () => {
    expect((await list(`q=${en('mo31209926121600')}`)).items.map((x) => x.orderNo)).toEqual(['MO3120992612160001'])
    expect((await list(`q=${en('WO3120')}`)).items.map((x) => x.orderNo)).toEqual(['WO3120992612160001'])
    expect((await list(`q=${en('MO999')}`)).items).toEqual([])
    // 商品：编码前缀 / 名称模糊
    expect((await list(`q=${en('i002')}`)).items.map((x) => x.orderNo)).toEqual([
      'WO3120992612160001', 'MO3120992612160001',
    ])
    expect((await list(`q=${en('梨')}`)).items.map((x) => x.orderNo)).toEqual([
      'WO3120992612160001', 'MO3120992612160001',
    ])
    // % 按字面量：不能把全表匹配出来
    expect((await list(`q=${en('%')}`)).items).toEqual([])
  })

  it('source / storeCode / from / to 筛选', async () => {
    expect((await list('source=wholesale')).items.map((x) => x.orderNo)).toEqual(['WO3120992612160001'])
    expect((await list('source=transfer')).items.map((x) => x.orderNo)).toEqual([
      'MO3120992612170002', 'MO3120992612160001',
    ])
    expect((await list(`storeCode=${en(EXT.code)}`)).items.map((x) => x.orderNo)).toEqual(['WO3120992612160001'])
    expect((await list('storeCode=S01')).items.map((x) => x.orderNo)).toEqual([
      'MO3120992612170002', 'MO3120992612160001',
    ])
    expect((await list('from=2026-12-17')).items.map((x) => x.orderNo)).toEqual(['MO3120992612170002'])
    expect((await list('to=2026-12-16')).items.map((x) => x.orderNo)).toEqual([
      'WO3120992612160001', 'MO3120992612160001',
    ])
    expect((await list('from=2026-12-16&to=2026-12-16&source=transfer')).items.map((x) => x.orderNo)).toEqual([
      'MO3120992612160001',
    ])
  })

  it('分页：page/size 透传，total 是筛选后的订单数（不是行数）', async () => {
    const p1 = await list('page=1&size=1')
    expect(p1.items.map((x) => x.orderNo)).toEqual(['MO3120992612170002'])
    expect(p1.total).toBe(3)
    expect(p1).toMatchObject({ page: 1, size: 1 })
    const p2 = await list('page=2&size=1')
    expect(p2.items.map((x) => x.orderNo)).toEqual(['WO3120992612160001'])
    // 超上界的 size 夹到 100（与 /tickets 同一口径）
    expect((await list('size=999')).size).toBe(100)
  })

  it('非法筛选值 ⇒ 400（不静默当「不过滤」）', async () => {
    for (const [qs, error] of [
      ['source=foo', 'INVALID_SOURCE'],
      ['from=2026-02-30', 'INVALID_DATE'],
      ['to=2026-12-16%2010:00', 'INVALID_DATE'],
    ] as const) {
      const res = await app.request(`/settlement-orders?${qs}`)
      expect(res.status, qs).toBe(400)
      expect((await res.json()) as { error: string }, qs).toEqual({ error })
    }
  })

  it('详情：摘要 + 明细行按 item_code/lot_no/line_key 排序；外部客户门店名取登记名', async () => {
    const res = await app.request('/settlement-orders/MO3120992612160001')
    expect(res.status).toBe(200)
    const d = (await res.json()) as SettlementOrderDetail
    expect(d).toMatchObject({
      orderNo: 'MO3120992612160001', source: 'transfer', storeCode: 'S01', storeName: '一号店',
      bizday: '2026-12-16', createTime: '2026-12-16 16:26:13', outTime: '2026-12-16 16:48:26',
      lineCount: 2, quantity: 37, amountMinor: 119000,
    })
    expect(d.lines).toEqual([
      { itemCode: 'I001', itemName: '苹果', lotNo: 'L1', lineKey: '0', unitName: '箱', quantity: 32, priceMinor: 3625, amountMinor: 116000 },
      { itemCode: 'I002', itemName: '梨', lotNo: 'L2', lineKey: '0', unitName: '箱', quantity: 5, priceMinor: 600, amountMinor: 3000 },
    ])

    const wo = (await (await app.request('/settlement-orders/WO3120992612160001')).json()) as SettlementOrderDetail
    expect(wo).toMatchObject({ storeCode: EXT.code, storeName: EXT.name, source: 'wholesale', lineCount: 1 })
    expect(wo.lines).toEqual([
      { itemCode: 'I002', itemName: '梨', lotNo: '', lineKey: '1', unitName: '箱', quantity: 5, priceMinor: 120, amountMinor: 600 },
    ])
  })

  it('详情：非法单号形状 ⇒ 400 INVALID_ORDER_NO；不存在 / 别的租户 ⇒ 404 NOT_FOUND', async () => {
    for (const bad of ['FOO', 'MO123', 'XX3120992612160001', 'MO3120992612160001x']) {
      const res = await app.request(`/settlement-orders/${bad}`)
      expect(res.status, bad).toBe(400)
      expect((await res.json()) as { error: string }, bad).toEqual({ error: 'INVALID_ORDER_NO' })
    }
    const miss = await app.request('/settlement-orders/MO3120992612999999')
    expect(miss.status).toBe(404)
    expect((await miss.json()) as { error: string }).toEqual({ error: 'NOT_FOUND' })
    // 别的租户的同号单：与不存在同形
    const cross = await app.request('/settlement-orders/MO3120992612169999')
    expect(cross.status).toBe(404)
  })
})
