// ticket-console.test.ts — 工单页对齐无极的服务端面（2026-11-26 / #2884）。
//
// 覆盖：筛选（状态/品牌/五个搜索项/处理时间）、计数语义、金额预览与落库一致、
// 处理必填（opinion/watermarkAt）与 remark 不再覆盖、小数报损数量、导出 Excel、
// 附件清单预签名、批量删除（含存储解析失败整单不动）、审计。
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import ExcelJS from 'exceljs'
import { storageRefOf } from '@platform/sdk'
import type { TenantStorageConfig } from '@platform/sdk'
import mod from '../index'
import { applyMigrations, buildTestApp, ensureDimTables, makeIdentity } from '../test-util'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip

const ORG = 'test-aftersales-console'
/** 对象存储指向一个必定拒绝连接的端口：删除会失败但很快返回，正好覆盖「孤儿对象」分支。 */
const TENANT_CFG: TenantStorageConfig = {
  kind: 's3',
  endpoint: 'http://127.0.0.1:9',
  region: 'xinan1',
  bucket: 'b1',
  accessKeyId: 'AKIATEST',
  secretAccessKey: 'sk-test',
}
const TENANT_REF = storageRefOf(TENANT_CFG)
const GHOST_REF = 's3|http://zos.ghost.test|ghost-bucket'

describePg('工单页对齐无极（#2884）', () => {
  const pool = new Pool({ connectionString: dbUrl })
  const manage = makeIdentity({ orgId: ORG, scopes: ['aftersales:manage', 'aftersales:delete'] })
  const guest = makeIdentity({ orgId: ORG, userId: 'openid-alice', scopes: ['aftersales:guest'] })
  const ctx = { pool }
  const appManage = buildTestApp(mod, manage, ctx, TENANT_CFG)
  const appGuest = buildTestApp(mod, guest, ctx, TENANT_CFG)

  let seq = 0

  /** 直接造工单：本文件关心查询/导出/删除，不重复走访客提单的完整链路。 */
  async function createTicket(over: Record<string, unknown> = {}): Promise<number> {
    seq++
    const t = {
      code: `AS-${String(90000000 + seq)}`,
      product_name: '苹果',
      store_name: '熊喵一号店',
      damage_quantity: '2.00',
      basic_quantity: '10.000000',
      settlement_price_minor: 450,
      status: 'pending',
      amount_type: null,
      amount_minor: 0,
      refund_ratio: null,
      operator: null,
      remark: '店员填的原因',
      opinion: '',
      watermark_at: null,
      related_order: '',
      processed_at: null,
      store_affiliation: 'matched',
      brand_code: '',
      brand_name: '',
      brand_source: '',
      brand_origin: '',
      store_level_code: '',
      store_level_name: '',
      store_level_source: '',
      settlement_lot_no: '',
      submission_quality: '',
      loss_category_name: '',
      // #3307：挂原单冻结的三元组（默认空 = 存量/未挂单行）——相关派生用例显式覆盖
      settlement_order_no: '',
      settlement_item_code: '',
      settlement_line_key: '',
      ...over,
    }
    const res = await pool.query<{ id: string }>(
      `insert into aftersales.ticket(
         org, code, product_name, store_name,
         damage_quantity, basic_quantity, settlement_price_minor,
         status, amount_type, amount_minor, refund_ratio, operator, remark, opinion,
         watermark_at, related_order, processed_at, store_affiliation,
         brand_code, brand_name, brand_source, brand_origin,
         store_level_code, store_level_name, store_level_source,
         settlement_lot_no, submission_quality, loss_category_name,
         settlement_order_no, settlement_item_code, settlement_line_key)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31)
       returning id`,
      [ORG, t.code, t.product_name, t.store_name, t.damage_quantity, t.basic_quantity,
        t.settlement_price_minor, t.status, t.amount_type, t.amount_minor, t.refund_ratio,
        t.operator, t.remark, t.opinion, t.watermark_at, t.related_order, t.processed_at,
        t.store_affiliation, t.brand_code, t.brand_name, t.brand_source, t.brand_origin,
        t.store_level_code, t.store_level_name, t.store_level_source,
        t.settlement_lot_no, t.submission_quality, t.loss_category_name,
        t.settlement_order_no, t.settlement_item_code, t.settlement_line_key],
    )
    return Number(res.rows[0]!.id)
  }

  async function addAttachment(ticketId: number, opts: { contentType?: string; ref?: string } = {}): Promise<void> {
    await pool.query(
      `insert into aftersales.ticket_attachment(org, ticket_id, object_key, content_type, size_bytes, storage_ref)
       values ($1,$2,$3,$4,$5,$6)`,
      [ORG, ticketId, `k/${ticketId}/${seq++}`, opts.contentType ?? 'image/jpeg', 10, opts.ref ?? ''],
    )
  }

  beforeAll(async () => {
    await applyMigrations(pool)
    await ensureDimTables(pool)
    for (const t of ['ticket_attachment', 'ticket', 'employee_store', 'employee', 'audit']) {
      await pool.query(`delete from aftersales.${t} where org = $1`, [ORG])
    }
    await pool.query('delete from data.dim_settlement_order_line where org = $1', [ORG])
    await pool.query('delete from data.dim_item where org = $1', [ORG])
    await pool.query('delete from data.dim_branch where org = $1', [ORG])
    await pool.query('delete from data.store_profile_audit where org = $1', [ORG])
    await pool.query('delete from data.store_profile where org = $1', [ORG])
    await pool.query('delete from data.brand_assignment where org = $1', [ORG])
    await pool.query('delete from data.brand_registry where org = $1', [ORG])
    await pool.query('delete from data.brand_audit where org = $1', [ORG])
    await pool.query('delete from data.store_level_registry where org = $1', [ORG])

    // 品牌字典 + 等级字典 + S01 门店画像（品牌熊喵 / 等级 A）。product 优先级在专门用例里临时加。
    await pool.query(
      `insert into data.brand_registry(org, code, name, sort, enabled, source)
       values ($1,'xiongmao','熊喵',1,true,'source_field'),
              ($1,'pptd','品品甜',2,true,'source_field')`, [ORG])
    await pool.query(
      `insert into data.store_level_registry(org, code, name, sort, enabled)
       values ($1,'A','一级',1,true), ($1,'B','二级',2,true)`, [ORG])
    await pool.query(
      `insert into data.store_profile(org, store_code, brand_code, brand_source, level_code, level_source)
       values ($1,'S01','xiongmao','source_field','A','manual')`, [ORG])

    await pool.query(
      `insert into data.dim_branch(org, code, name, enable, source_book, snapshot)
       values ($1,'S01','熊喵一号店',true,'3120',current_date)`, [ORG])
    await pool.query(
      `insert into data.dim_item(org, item_code, name, sale_cease, source_book, snapshot)
       values ($1,'I001','苹果',false,'3120',current_date)`, [ORG])
    await pool.query(
      `insert into data.dim_settlement_order_line(
         org, source, store_code, store_name, order_no, order_bizday, order_time,
         item_code, item_name, line_key, quantity, money, price_minor)
       values ($1,'transfer','S01','熊喵一号店','MO3120992607050085',current_date - 1,'2026-10-07 11:07:31',
               'I001','苹果','0',12.5,5625,450)`, [ORG])

    const e = await pool.query<{ id: string }>(
      `insert into aftersales.employee(org, name, phone, open_id, approve_status)
       values ($1,'alice','13800000001','openid-alice','approved') returning id`, [ORG])
    await pool.query(
      `insert into aftersales.employee_store(org, employee_id, store_code) values ($1,$2,'S01')`,
      [ORG, e.rows[0]!.id])
  })

  afterAll(async () => {
    for (const t of ['ticket_attachment', 'ticket', 'employee_store', 'employee', 'audit']) {
      await pool.query(`delete from aftersales.${t} where org = $1`, [ORG])
    }
    await pool.query('delete from data.dim_settlement_order_line where org = $1', [ORG])
    await pool.query('delete from data.dim_item where org = $1', [ORG])
    await pool.query('delete from data.dim_branch where org = $1', [ORG])
    await pool.query('delete from data.store_profile_audit where org = $1', [ORG])
    await pool.query('delete from data.store_profile where org = $1', [ORG])
    await pool.query('delete from data.brand_assignment where org = $1', [ORG])
    await pool.query('delete from data.brand_registry where org = $1', [ORG])
    await pool.query('delete from data.brand_audit where org = $1', [ORG])
    await pool.query('delete from data.store_level_registry where org = $1', [ORG])
    expect(pool.ended, '池在本 afterAll 之前已被 end').toBe(false)
    await pool.end().catch(() => {})
  })

  // ── 建单：小数报损数量 + 基本数量冻结 ──────────────────────────────────────

  it('提单：damageQuantity 接受两位小数，且 basic_quantity 冻结结算行数量', async () => {
    const res = await appGuest.request('/guest/tickets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientRequestId: 'req-decimal', storeCode: 'S01', itemCode: 'I001',
        orderNo: 'MO3120992607050085', lineKey: '0', damageQuantity: 1.25,
      }),
    })
    expect(res.status).toBe(201)
    const { id } = (await res.json()) as { id: number }
    const row = await pool.query(
      `select damage_quantity, basic_quantity,
              brand_code, brand_name, brand_source, brand_origin,
              store_level_code, store_level_name, store_level_source
         from aftersales.ticket where org = $1 and id = $2`,
      [ORG, id],
    )
    expect(Number(row.rows[0].damage_quantity)).toBe(1.25)
    expect(Number(row.rows[0].basic_quantity)).toBe(12.5)
    // 品牌/等级快照：S01 的门店画像（beforeAll 种了）⇒ 熊喵/source_field + 一级/manual
    expect(row.rows[0]).toMatchObject({
      brand_code: 'xiongmao', brand_name: '熊喵', brand_source: 'store', brand_origin: 'source_field',
      store_level_code: 'A', store_level_name: '一级', store_level_source: 'manual',
    })
  })

  it('提单：品牌解析 product > store（product 覆盖 store）', async () => {
    await pool.query(
      `insert into data.brand_assignment(org, subject_type, subject_code, brand_code, source, locked)
       values ($1,'product','I001','pptd','manual',true)
       on conflict (org, subject_type, subject_code)
       do update set brand_code = excluded.brand_code, source = excluded.source, locked = true`,
      [ORG])
    try {
      const res = await appGuest.request('/guest/tickets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientRequestId: 'req-brand-product', storeCode: 'S01', itemCode: 'I001',
          orderNo: 'MO3120992607050085', lineKey: '0', damageQuantity: 1,
        }),
      })
      expect(res.status).toBe(201)
      const { id } = (await res.json()) as { id: number }
      const row = await pool.query(
        `select brand_code, brand_name, brand_source, brand_origin
           from aftersales.ticket where org = $1 and id = $2`, [ORG, id])
      expect(row.rows[0]).toMatchObject({
        brand_code: 'pptd', brand_name: '品品甜', brand_source: 'product', brand_origin: 'manual',
      })
    } finally {
      await pool.query(
        `delete from data.brand_assignment
          where org = $1 and subject_type = 'product' and subject_code = 'I001'`, [ORG])
    }
  })

  it('提单：三位小数 ⇒ 400 INVALID_BODY', async () => {
    const res = await appGuest.request('/guest/tickets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        clientRequestId: 'req-third-decimal', storeCode: 'S01', itemCode: 'I001',
        orderNo: 'MO3120992607050085', lineKey: '0', damageQuantity: 1.234,
      }),
    })
    expect(res.status).toBe(400)
  })

  // ── 列表筛选 / 计数 ────────────────────────────────────────────────────────

  it('GET /tickets：状态/品牌/搜索/处理时间筛选，非法值 400', async () => {
    const xm = await createTicket({
      code: 'AS-90000101', store_name: '熊喵一号店', product_name: '苹果',
      brand_code: 'xiongmao', brand_name: '熊喵', brand_source: 'store', brand_origin: 'source_field',
      store_level_code: 'A', store_level_name: '一级', store_level_source: 'manual',
    })
    const ppAt = new Date()
    const pp = await createTicket({
      code: 'AS-90000102', store_name: '品品甜二号店', product_name: '香蕉',
      status: 'completed', amount_type: 'ratio', amount_minor: 800, refund_ratio: '0.5000',
      opinion: '已处理', watermark_at: '2026-11-25', processed_at: ppAt,
      brand_code: 'pptd', brand_name: '品品甜', brand_source: 'store', brand_origin: 'source_field',
      store_level_code: 'B', store_level_name: '二级', store_level_source: 'manual',
    })
    const wh = await createTicket({ code: 'AS-90000103', store_name: '仓储中心', product_name: '橙子', status: 'cancelled' })
    await addAttachment(xm, { contentType: 'image/jpeg' })
    await addAttachment(xm, { contentType: 'video/mp4' })
    await addAttachment(pp, { contentType: 'image/png' })

    const list = async (qs: string) => {
      const res = await appManage.request(`/tickets?${qs}`)
      expect(res.status, qs).toBe(200)
      return (await res.json()) as { items: Record<string, unknown>[]; total: number }
    }

    expect((await list('status=pending')).items.map((i) => i.id)).toContain(xm)
    expect((await list('brand=xiongmao')).items.map((i) => i.id)).toContain(xm)
    expect((await list('brand=xiongmao')).items.map((i) => i.id)).not.toContain(pp)
    expect((await list('brand=pptd')).items.map((i) => i.id)).toContain(pp)
    expect((await list('code=AS-90000102')).items.map((i) => i.id)).toEqual([pp])
    expect((await list(`product=${encodeURIComponent('香蕉')}`)).items.map((i) => i.id)).toEqual([pp])
    expect((await list(`store=${encodeURIComponent('品品甜')}`)).items.map((i) => i.id)).toEqual([pp])
    expect((await list(`opinion=${encodeURIComponent('已处理')}`)).items.map((i) => i.id)).toEqual([pp])
    // 处理时间：只 completed 有值 ⇒ 当天范围应只命中 pp
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
    expect((await list(`processedFrom=${today}&processedTo=${today}`)).items.map((i) => i.id)).toEqual([pp])
    // 2026-12-02：精确到分（`YYYY-MM-DD HH:mm`）——同一分钟命中、下一分钟不再命中
    const minute = ppAt.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 16)
    expect((await list(
      `processedFrom=${encodeURIComponent(minute)}&processedTo=${encodeURIComponent(minute)}`,
    )).items.map((i) => i.id)).toEqual([pp])
    const nextMinute = new Date(ppAt.getTime() + 60_000)
      .toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 16)
    expect((await list(`processedFrom=${encodeURIComponent(nextMinute)}`)).items).toEqual([])
    // 未分类（brand_code='') 不在任何品牌结果里，但可被 __unclassified__ 筛出
    expect((await list('brand=pptd')).items.map((i) => i.id)).not.toContain(wh)
    expect((await list('brand=__unclassified__')).items.map((i) => i.id)).toContain(wh)

    // 等级筛选：A/B 各自命中；未分级可单独筛
    expect((await list('level=A')).items.map((i) => i.id)).toContain(xm)
    expect((await list('level=A')).items.map((i) => i.id)).not.toContain(pp)
    expect((await list('level=B')).items.map((i) => i.id)).toContain(pp)
    expect((await list('level=__unleveled__')).items.map((i) => i.id)).toContain(wh)
    // 等级 + 品牌组合：A 里没有品品甜
    expect((await list('level=A&brand=pptd')).items.map((i) => i.id)).not.toContain(pp)

    // 行字段：品牌快照 / 报损金额（毛额）/ 附件计数 / 售后意见 / 水印
    const row = (await list('code=AS-90000101')).items[0]!
    expect(row.brand_code).toBe('xiongmao')
    expect(row.brand_name).toBe('熊喵')
    expect(row.store_level_code).toBe('A')
    expect(row.store_level_name).toBe('一级')
    expect(row.damage_amount_minor).toBe(900)
    expect(row.image_count).toBe(1)
    expect(row.video_count).toBe(1)
    const processed = (await list('code=AS-90000102')).items[0]!
    expect(processed.opinion).toBe('已处理')
    expect(processed.watermark_at).toBe('2026-11-25')
    expect(processed.damage_amount_minor).toBe(900)

    for (const qs of [
      'status=foo', 'brand=foo', 'level=__bad__', 'processedFrom=2026-02-30',
      // 分钟格式也要校验真实性/形状（不能把坏值当「不过滤」）
      `processedFrom=${encodeURIComponent('2026-02-30 10:00')}`,
      `processedTo=${encodeURIComponent('2026-11-20 10:3')}`,
    ]) {
      expect((await appManage.request(`/tickets?${qs}`)).status, qs).toBe(400)
    }
  })

  it('「关联订单」读侧只认 settlement_order_no（#3309）：搜索 / 列表 / 导出不再回退 old related_order 列', async () => {
    const derived = await createTicket({
      code: 'AS-90000111', settlement_order_no: 'MO3120992612160053', related_order: '',
    })
    // 旧列有值、冻结单号为空（历史/导入形态）：不再被读到
    const legacy = await createTicket({
      code: 'AS-90000112', settlement_order_no: '', related_order: 'GB20260731001',
    })
    const search = async (q: string) => {
      const res = await appManage.request(`/tickets?relatedOrder=${encodeURIComponent(q)}`)
      expect(res.status).toBe(200)
      return (await res.json()) as { items: Array<{ id: number; related_order: string }> }
    }
    const byOrder = await search('MO3120992612160053')
    expect(byOrder.items.map((i) => i.id)).toEqual([derived])
    expect(byOrder.items[0]!.related_order).toBe('MO3120992612160053')
    const byLegacy = await search('GB20260731001')
    expect(byLegacy.items.map((i) => i.id)).toEqual([])
    const legacyRow = ((await (await appManage.request('/tickets?code=AS-90000112')).json()) as {
      items: Array<{ id: number; related_order: string }>
    }).items.find((i) => i.id === legacy)
    expect(legacyRow?.related_order).toBe('')

    const res = await appManage.request('/tickets/export?range=filtered&code=AS-90000111&columns=code,relatedOrder')
    expect(res.status).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()))
    const ws = wb.getWorksheet('售后工单')!
    expect([1, 2].map((c) => ws.getRow(1).getCell(c).value)).toEqual(['工单编号', '关联订单'])
    expect(ws.getRow(2).getCell(2).value).toBe('MO3120992612160053')
  })

  it('GET /tickets/counts：状态全局、品牌跟随 status + 搜索 + 时间（最末级）', async () => {
    const res = await appManage.request('/tickets/counts')
    const body = (await res.json()) as {
      status: { all: number; pending: number; completed: number; cancelled: number }
      brand: {
        options: { code: string; name: string; count: number }[]
        unclassified: number
        showFilter: boolean
        degraded: boolean
      }
      level: {
        options: { code: string; name: string; count: number }[]
        unleveled: number
        showFilter: boolean
        degraded: boolean
      }
    }
    expect(body.status.all).toBe(body.status.pending + body.status.completed + body.status.cancelled)
    expect(body.status.completed).toBeGreaterThanOrEqual(1)
    // 等级行：两个等级 ⇒ showFilter；A/B 都有单
    expect(body.level.showFilter).toBe(true)
    expect(body.level.degraded).toBe(false)
    expect(body.level.options.find((o) => o.code === 'A')?.count).toBeGreaterThanOrEqual(1)
    expect(body.level.options.find((o) => o.code === 'B')?.count).toBeGreaterThanOrEqual(1)
    // 不带 status：品牌计数是全量分布（熊喵 ≥ 1、品品甜 ≥ 1）
    const opt = (b: typeof body, code: string) => b.brand.options.find((o) => o.code === code)?.count ?? 0
    expect(opt(body, 'xiongmao')).toBeGreaterThanOrEqual(1)
    expect(opt(body, 'pptd')).toBeGreaterThanOrEqual(1)
    expect(body.brand.showFilter).toBe(true)
    expect(body.brand.degraded).toBe(false)

    const completed = (await (await appManage.request('/tickets/counts?status=completed')).json()) as typeof body
    // 状态计数仍是全局的（不因 status 参数而变）
    expect(completed.status.all).toBe(body.status.all)
    // 品牌计数只跟 completed
    expect(opt(completed, 'pptd')).toBeGreaterThanOrEqual(1)
    expect(opt(completed, 'xiongmao')).toBe(0)

    expect((await appManage.request('/tickets/counts?status=foo')).status).toBe(400)
  })

  it('品牌是最末级筛选：计数跟随搜索/时间，且排除 brand 自身', async () => {
    type Counts = {
      status: { all: number }
      brand: { options: { code: string; name: string; count: number }[]; unclassified: number }
      level: { options: { code: string; name: string; count: number }[]; unleveled: number }
    }
    const get = async (qs: string) => {
      const res = await appManage.request(`/tickets/counts?${qs}`)
      expect(res.status, qs).toBe(200)
      return (await res.json()) as Counts
    }
    const opt = (b: Counts, code: string) => b.brand.options.find((o) => o.code === code)?.count ?? 0
    const lvl = (b: Counts, code: string) => b.level.options.find((o) => o.code === code)?.count ?? 0

    const all = await get('')
    const banana = await get(`product=${encodeURIComponent('香蕉')}`)
    // 搜索只命中品品甜香蕉那张：熊喵归零、品品甜 1、未分类 0
    expect(opt(banana, 'pptd')).toBe(1)
    expect(opt(banana, 'xiongmao')).toBe(0)
    expect(banana.brand.unclassified).toBe(0)
    // 状态计数仍全局
    expect(banana.status.all).toBe(all.status.all)

    // brand 参数被排除：带上 brand=pptd 不改变品牌分布（否则其他品牌会全部归零）
    const bananaWithBrand = await get(`product=${encodeURIComponent('香蕉')}&brand=pptd`)
    expect(opt(bananaWithBrand, 'pptd')).toBe(1)
    expect(opt(bananaWithBrand, 'xiongmao')).toBe(0)

    // 未分类跟随搜索
    const orange = await get(`product=${encodeURIComponent('橙子')}`)
    expect(orange.brand.unclassified).toBe(1)

    // 处理时间范围同样进入品牌计数；pp 的 processed_at 是今天
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
    const dated = await get(`processedFrom=${today}&processedTo=${today}`)
    expect(opt(dated, 'pptd')).toBe(1)
    expect(opt(dated, 'xiongmao')).toBe(0)
    expect(dated.brand.unclassified).toBe(0)
    expect(dated.status.all).toBe(all.status.all)

    // 等级计数排除品牌：带 brand 参数不改变等级分布
    expect(lvl(bananaWithBrand, 'B')).toBe(lvl(banana, 'B'))
    expect(lvl(bananaWithBrand, 'A')).toBe(lvl(banana, 'A'))
    // 品牌计数含等级：level=B 下熊喵（A 级）归零，品品甜仍可点
    const onlyB = await get('level=B')
    expect(opt(onlyB, 'pptd')).toBeGreaterThanOrEqual(1)
    expect(opt(onlyB, 'xiongmao')).toBe(0)
  })

  it('历史品牌（不在字典里）仍可筛/计数：禁用不删、历史不丢', async () => {
    const legacy = await createTicket({
      code: 'AS-90000104', store_name: '老店', brand_code: 'legacy', brand_name: '旧品牌',
    })
    const counts = (await (await appManage.request('/tickets/counts')).json()) as {
      brand: { options: { code: string; name: string; count: number }[] }
    }
    const opt = counts.brand.options.find((o) => o.code === 'legacy')
    expect(opt).toMatchObject({ code: 'legacy', name: '旧品牌' })
    expect(opt!.count).toBeGreaterThanOrEqual(1)

    const list = (await (await appManage.request('/tickets?brand=legacy')).json()) as {
      items: { id: number }[]
    }
    expect(list.items.map((i) => i.id)).toContain(legacy)
  })

  // ── 金额预览 / 处理 ────────────────────────────────────────────────────────

  it('quote 与 process 用同一个函数：预览 800 分 = 落库 800 分；remark 不被覆盖', async () => {
    const id = await createTicket({ damage_quantity: '10.00', basic_quantity: '4.000000', settlement_price_minor: 100 })

    const quote = await appManage.request(`/tickets/${id}/quote`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountType: 'ratio', refundRatio: 0.5 }),
    })
    expect(quote.status).toBe(200)
    const q = (await quote.json()) as { amountMinor: number; damageAmountMinor: number }
    expect(q.amountMinor).toBe(800) // (10 − 4×0.5) × 100
    expect(q.damageAmountMinor).toBe(1000)

    // 预览不写库
    const before = await pool.query('select status, amount_minor from aftersales.ticket where org = $1 and id = $2', [ORG, id])
    expect(before.rows[0]).toMatchObject({ status: 'pending', amount_minor: '0' })

    const proc = await appManage.request(`/tickets/${id}/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        amountType: 'ratio', refundRatio: 0.5, opinion: '按比例赔付',
        watermarkAt: '2026-11-26', submissionQuality: 'incomplete',
      }),
    })
    expect(proc.status).toBe(200)
    const after = await pool.query(
      `select status, amount_minor, refund_ratio, operator, remark, opinion,
              watermark_at::text, submission_quality, processed_at
         from aftersales.ticket where org = $1 and id = $2`, [ORG, id])
    expect(after.rows[0]).toMatchObject({
      status: 'completed', amount_minor: '800', refund_ratio: '0.5000',
      remark: '店员填的原因', opinion: '按比例赔付', watermark_at: '2026-11-26',
      submission_quality: 'incomplete',
    })
    expect(after.rows[0].processed_at).not.toBeNull()

    const audit = await pool.query(
      `select detail from aftersales.audit where org = $1 and action = 'ticket.process' and target = $2`,
      [ORG, String(id)])
    expect(audit.rows[0].detail).toMatchObject({
      amountMinor: 800, watermarkAt: '2026-11-26', submissionQuality: 'incomplete',
    })
  })

  it('quote：已处理也可预览（二次编辑）；reject 预览 0 分', async () => {
    const done = await createTicket({ status: 'completed', amount_type: 'reject', amount_minor: 0 })
    const res = await appManage.request(`/tickets/${done}/quote`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountType: 'reject' }),
    })
    // 2026-12-03：二次编辑要求已处理工单也能实时预览金额 ⇒ 不再是 409。
    expect(res.status).toBe(200)

    const pending = await createTicket({})
    const q = await appManage.request(`/tickets/${pending}/quote`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountType: 'reject' }),
    })
    expect(q.status).toBe(200)
    expect((await q.json()) as { amountMinor: number }).toMatchObject({ amountMinor: 0 })
  })

  it('process：缺 opinion / watermarkAt / submissionQuality ⇒ 400（均必填）', async () => {
    const id = await createTicket({})
    for (const body of [
      { amountType: 'reject', watermarkAt: '2026-11-26' },
      { amountType: 'reject', opinion: '意见' },
      { amountType: 'reject', opinion: '', watermarkAt: '2026-11-26', submissionQuality: 'normal' },
      { amountType: 'reject', opinion: '意见', watermarkAt: '2026-02-30', submissionQuality: 'normal' },
      // 规范性是枚举：缺省与未知值都拒（存量调用方升级前会在这里被明确挡住，不会静默落空串）
      { amountType: 'reject', opinion: '意见', watermarkAt: '2026-11-26' },
      { amountType: 'reject', opinion: '意见', watermarkAt: '2026-11-26', submissionQuality: 'bogus' },
    ]) {
      const res = await appManage.request(`/tickets/${id}/process`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
  })

  it('处理可标注损耗类别（字典 code + 名称快照），非法 code 400', async () => {
    await pool.query(`delete from aftersales.dict_item where org = $1 and dict_key = 'loss_category'`, [ORG])
    await pool.query(
      `insert into aftersales.dict_item(org, dict_key, code, label, enabled)
       values ($1,'loss_category','lc1','运输损耗',true)`, [ORG])
    const id = await createTicket({})
    const post = (body: unknown) => appManage.request(`/tickets/${id}/process`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const ok = await post({
      amountType: 'reject', opinion: '核实损耗', watermarkAt: '2026-12-10',
      submissionQuality: 'normal', lossCategory: 'lc1',
    })
    expect(ok.status).toBe(200)
    const row = await pool.query(
      `select loss_category_code, loss_category_name from aftersales.ticket where org = $1 and id = $2`,
      [ORG, id])
    expect(row.rows[0]).toMatchObject({ loss_category_code: 'lc1', loss_category_name: '运输损耗' })

    const bad = await post({
      amountType: 'reject', opinion: 'x', watermarkAt: '2026-12-10',
      submissionQuality: 'not-in-dict',
    })
    expect(bad.status).toBe(400)
  })

  it('二次编辑：已处理工单可再次处理（可改判驳回），审计保留两条', async () => {
    const id = await createTicket({})
    const post = (body: unknown) => appManage.request(`/tickets/${id}/process`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    expect((await post({
      amountType: 'ratio', refundRatio: 0.1, opinion: '首次通过',
      watermarkAt: '2026-12-01', submissionQuality: 'normal',
    })).status).toBe(200)

    // 2026-12-03：已处理不再终态 —— 第二次处理允许改判（这里 ratio → reject）。
    expect((await post({
      amountType: 'reject', opinion: '改判驳回',
      watermarkAt: '2026-12-02', submissionQuality: 'false_claim',
    })).status).toBe(200)

    const row = await pool.query(
      `select status, amount_type, amount_minor, opinion, submission_quality
         from aftersales.ticket where org = $1 and id = $2`, [ORG, id])
    expect(row.rows[0]).toMatchObject({
      status: 'cancelled', amount_type: 'reject', amount_minor: '0',
      opinion: '改判驳回', submission_quality: 'false_claim',
    })

    const audits = await pool.query(
      `select detail from aftersales.audit
        where org = $1 and action = 'ticket.process' and target = $2 order by id`, [ORG, String(id)])
    expect(audits.rows).toHaveLength(2)
    expect(audits.rows[0]!.detail).toMatchObject({ fromStatus: 'pending', toStatus: 'completed' })
    expect(audits.rows[1]!.detail).toMatchObject({ fromStatus: 'completed', toStatus: 'cancelled' })

    // 已处理的工单也能做金额预览（编辑弹窗要实时预览）
    const q = await appManage.request(`/tickets/${id}/quote`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amountType: 'fixed', amountMinor: 100 }),
    })
    expect(q.status).toBe(200)
  })

  // ── 导出 / 附件清单 ────────────────────────────────────────────────────────

  it('GET /tickets/export：服务端 Excel + 列选择；未知列 400', async () => {
    const res = await appManage.request('/tickets/export?range=all&columns=code,damageAmount,refundAmount')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('spreadsheetml')
    expect(res.headers.get('content-disposition')).toContain("filename*=UTF-8''")

    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()))
    const ws = wb.getWorksheet('售后工单')!
    expect([1, 2, 3].map((c) => ws.getRow(1).getCell(c).value)).toEqual(['工单编号', '报损金额', '赔付金额'])
    expect(ws.rowCount).toBeGreaterThan(1)

    expect((await appManage.request('/tickets/export?range=all&columns=nope')).status).toBe(400)
    expect((await appManage.request('/tickets/export?range=nope')).status).toBe(400)
  })

  it('导出列顺序按请求顺序（勾选顺序），不按白名单固定序', async () => {
    const res = await appManage.request('/tickets/export?range=all&columns=refundAmount,code,damageAmount')
    expect(res.status).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()))
    const ws = wb.getWorksheet('售后工单')!
    expect([1, 2, 3].map((c) => ws.getRow(1).getCell(c).value)).toEqual(['赔付金额', '工单编号', '报损金额'])
  })

  it('导出含批次号 / 提报规范性（标签）/ 损耗类别（快照名）', async () => {
    await createTicket({
      code: 'AS-90000398', settlement_lot_no: 'LOT-A、LOT-B',
      submission_quality: 'normal', loss_category_name: '运输损耗',
    })
    const res = await appManage.request('/tickets/export?range=filtered&code=AS-90000398&columns=code,lotNo,submissionQuality,lossCategory')
    expect(res.status).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()))
    const ws = wb.getWorksheet('售后工单')!
    expect([1, 2, 3, 4].map((c) => ws.getRow(1).getCell(c).value))
      .toEqual(['工单编号', '批次号', '提报规范性', '损耗类别'])
    const row = ws.getRow(2)
    expect(row.getCell(2).value).toBe('LOT-A、LOT-B')
    // code → 字典标签（默认项 normal 的标签）
    expect(row.getCell(3).value).toBe('正常提交')
    // 损耗类别导出名称快照，不查字典
    expect(row.getCell(4).value).toBe('运输损耗')
  })

  it('导出新增发货数量与单价两列', async () => {
    await createTicket({ code: 'AS-90000399', basic_quantity: '8.000000', settlement_price_minor: 320 })
    const res = await appManage.request('/tickets/export?range=selected&ids=&columns=code,shippedQuantity,unitPrice')
    // ids 空 ⇒ 400；用筛选范围导出（code 唯一）再断言列值与表头。
    expect(res.status).toBe(400)
    const ok = await appManage.request('/tickets/export?range=filtered&code=AS-90000399&columns=code,shippedQuantity,unitPrice')
    expect(ok.status).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await ok.arrayBuffer()))
    const ws = wb.getWorksheet('售后工单')!
    expect([1, 2, 3].map((c) => ws.getRow(1).getCell(c).value)).toEqual(['工单编号', '发货数量', '单价'])
    const row = ws.getRow(2)
    expect(row.getCell(1).value).toBe('AS-90000399')
    expect(row.getCell(2).value).toBe(8)
    expect(row.getCell(3).value).toBe(3.2)
  })

  it('GET /tickets/export-manifest：只列有附件的工单，URL 是预签名', async () => {
    const withAtt = await createTicket({ code: 'AS-90000201' })
    const without = await createTicket({ code: 'AS-90000202' })
    await addAttachment(withAtt, { ref: TENANT_REF, contentType: 'image/jpeg' })

    const res = await appManage.request(`/tickets/export-manifest?range=selected&ids=${withAtt},${without}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      tickets: { id: number; attachments: { url: string | null }[] }[]
    }
    expect(body.tickets.map((t) => t.id)).toEqual([withAtt])
    expect(body.tickets[0]!.attachments[0]!.url).toMatch(/^http/)

    expect((await appManage.request('/tickets/export-manifest?range=selected&ids=')).status).toBe(400)
  })

  // ── 批量删除 ───────────────────────────────────────────────────────────────

  it('批量删除：删附件行 + 工单 + 审计；对象删不掉只留孤儿（不回滚）', async () => {
    const id = await createTicket({ code: 'AS-90000301' })
    await addAttachment(id, { ref: TENANT_REF })

    const res = await appManage.request('/tickets/batch-delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: [id] }),
    })
    expect(res.status).toBe(200)
    expect((await res.json()) as { deleted: number[] }).toMatchObject({ deleted: [id] })

    const ticket = await pool.query('select 1 from aftersales.ticket where org = $1 and id = $2', [ORG, id])
    const att = await pool.query('select 1 from aftersales.ticket_attachment where org = $1 and ticket_id = $2', [ORG, id])
    expect(ticket.rowCount).toBe(0)
    expect(att.rowCount).toBe(0)
    const audit = await pool.query(
      `select detail from aftersales.audit where org = $1 and action = 'ticket.delete' and target = 'AS-90000301'`,
      [ORG])
    expect(audit.rows[0].detail).toMatchObject({ status: 'pending', attachments: 1 })
  })

  it('批量删除：附件存储解析不出来 ⇒ 该单整体不动', async () => {
    const id = await createTicket({ code: 'AS-90000302' })
    await addAttachment(id, { ref: GHOST_REF })

    const res = await appManage.request('/tickets/batch-delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: [id] }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { deleted: number[]; failed: { id: number; error: string }[] }
    expect(body.deleted).toEqual([])
    expect(body.failed[0]).toMatchObject({ id, error: 'STORAGE_UNRESOLVED' })
    const ticket = await pool.query('select 1 from aftersales.ticket where org = $1 and id = $2', [ORG, id])
    expect(ticket.rowCount).toBe(1)
  })

  it('批量删除：空/超限/非整数 ⇒ 400', async () => {
    for (const body of [{ ids: [] }, { ids: Array.from({ length: 101 }, (_, i) => i + 1) }, { ids: [1.5] }]) {
      const res = await appManage.request('/tickets/batch-delete', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      expect(res.status).toBe(400)
    }
  })
})
