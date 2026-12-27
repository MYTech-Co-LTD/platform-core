import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import { storageRefOf } from '@platform/sdk'
import type { TenantStorageConfig } from '@platform/sdk'
import mod from '../index'
import { applyMigrations, buildTestApp, ensureDimTables, makeIdentity } from '../test-util'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip

// 与其他测试文件共用同一个临时 org 前缀，避免互相看见对方的行。
const ORG = 'test-aftersales-ticket'
const OTHER_ORG = 'test-aftersales-ticket-other'

/** 本请求注入的存储配置（M3c 步 4）。本文件**不 stub env**：平台默认因此为 null，
 *  于是「ref 解析不出来」是这里的默认情形之一（见末尾那条降级用例）。 */
const TENANT_CFG: TenantStorageConfig = {
  kind: 's3',
  endpoint: 'https://zos.tenant.test',
  region: 'xinan1',
  bucket: 'tenant-b1',
  accessKeyId: 'AKIATENANT',
  secretAccessKey: 'sk-tenant',
}
const TENANT_REF = storageRefOf(TENANT_CFG)
/** 两边都对不上的 ref（模拟「配置换过、旧桶读不了」）。
 *  ⚠️ 下面两条用例**各用一个不同的 ghost ref**：warn 的 60s 去重键是 `org|ref`，
 *  共用同一个 ref 时第二条用例的 warn 会被去重吃掉 ⇒ 断言变成随机成败。 */
const GHOST_REF = 's3|https://zos.ghost.test|ghost-bucket'
const GHOST_REF_2 = 's3|https://zos.ghost2.test|ghost-bucket-2'

describePg('工单域', () => {
  const pool = new Pool({ connectionString: dbUrl })
  const manage = makeIdentity({ orgId: ORG, scopes: ['aftersales:manage'] })
  const guest = makeIdentity({ orgId: ORG, userId: 'openid-alice', scopes: ['aftersales:guest'] })
  const guestBob = makeIdentity({ orgId: ORG, userId: 'openid-bob', scopes: ['aftersales:guest'] })
  // 同店（S01）的另一名已审批员工：验「同店可见」
  const guestCarol = makeIdentity({ orgId: ORG, userId: 'openid-carol', scopes: ['aftersales:guest'] })
  // 完全未注册（无 employee 行）：验「未注册 ⇒ 403」
  const guestNobody = makeIdentity({ orgId: ORG, userId: 'openid-nobody', scopes: ['aftersales:guest'] })
  // buildTestApp 的第三个参数是宿主的 ModuleContext（本仓模块只用到 pool）。
  // 第 4 参是**本请求的存储配置**（M3c 步 4）：与宿主投影同形状。旧注释说「不要在这里塞
  // storage，模块自己从 process.env 解析」——那句描述的是**装载期形态**，已被本步消灭；
  // 现在的注入点就是它，且是唯一能把配置交给模块的方式。
  const ctx = { pool }
  const appManage = buildTestApp(mod, manage, ctx, TENANT_CFG)
  const appGuest = buildTestApp(mod, guest, ctx, TENANT_CFG)
  const appGuestBob = buildTestApp(mod, guestBob, ctx, TENANT_CFG)
  const appGuestCarol = buildTestApp(mod, guestCarol, ctx, TENANT_CFG)
  const appGuestNobody = buildTestApp(mod, guestNobody, ctx, TENANT_CFG)

  beforeAll(async () => {
    await applyMigrations(pool)
    await ensureDimTables(pool)
    await pool.query('delete from aftersales.ticket where org = $1', [ORG])
    await pool.query('delete from data.dim_settlement_order_line where org = $1', [ORG])
    await pool.query('delete from data.dim_item where org = $1', [ORG])
    await pool.query('delete from data.dim_branch where org = $1', [ORG])
    // #500 段③：消费源 = 发布面（模拟「发布完成」）。取价行：单价 500 分/件（=5 元，与
    // domain 测试同一组数）；MO 行挂门店 S01（串店用例用另一行验证 ORDER_STORE_MISMATCH）。
    await pool.query(
      `insert into data.dim_branch(org, code, name, enable, source_book, snapshot)
       values ($1,'S01','测试门店',true,'3120',current_date)`,
      [ORG],
    )
    await pool.query(
      `insert into data.dim_item(org, item_code, name, sale_cease, source_book, snapshot)
       values ($1,'I001','测试商品',false,'3120',current_date)`,
      [ORG],
    )
    // 2026-11-25 归属执法：访客必须**已审批**且在目标门店，才能提单/看单。
    // alice → S01（主路径）；bob 不建档案（未注册）；carol → S01（同店，验「同店可见」）。
    await pool.query('delete from aftersales.employee_store where org = $1', [ORG])
    await pool.query('delete from aftersales.employee where org = $1', [ORG])
    const alice = await pool.query<{ id: string }>(
      `insert into aftersales.employee(org, name, phone, open_id, approve_status)
       values ($1, 'alice', '13800000001', 'openid-alice', 'approved') returning id`, [ORG])
    const carol = await pool.query<{ id: string }>(
      `insert into aftersales.employee(org, name, phone, open_id, approve_status)
       values ($1, 'carol', '13800000003', 'openid-carol', 'approved') returning id`, [ORG])
    const bob = await pool.query<{ id: string }>(
      `insert into aftersales.employee(org, name, phone, open_id, approve_status)
       values ($1, 'bob', '13800000002', 'openid-bob', 'approved') returning id`, [ORG])
    await pool.query(
      `insert into aftersales.employee_store(org, employee_id, store_code)
       values ($1,$2,'S01'), ($1,$3,'S01'), ($1,$4,'S01')`,
      [ORG, alice.rows[0]!.id, carol.rows[0]!.id, bob.rows[0]!.id],
    )
    // 多绑用例的两个 openid 也要有已审批档案（归属执法后，无档案一律 403）
    for (const [openid, name] of [['openid-mba', 'mba'], ['openid-mbb', 'mbb']] as const) {
      const e = await pool.query<{ id: string }>(
        `insert into aftersales.employee(org, name, phone, open_id, approve_status)
         values ($1, $2, '13800009000', $3, 'approved') returning id`, [ORG, name, openid])
      await pool.query(
        `insert into aftersales.employee_store(org, employee_id, store_code) values ($1,$2,'S01')`,
        [ORG, e.rows[0]!.id])
    }
    await pool.query(
      `insert into data.dim_settlement_order_line(
         org, source, store_code, store_name, order_no, order_bizday, order_time, order_out_time,
         item_code, item_name, lot_no, item_unit, line_key, quantity, money, price_minor)
       values ($1,'transfer','S01','测试门店','MO3120992607050085',current_date - 1,'2026-10-07 11:07:31','2026-10-07 15:20:00',
               'I001','测试商品','LOT-A、LOT-B','箱','0',30,1500,500),
              ($1,'wholesale','S99','品品甜外地仓','WO3120992609180055',current_date - 1,'2026-10-07 11:07:31','2026-10-07 15:25:00',
               'I001','测试商品','','件','0',10,990,99)`,
      [ORG],
    )
  })

  afterAll(async () => {
    await pool.query('delete from aftersales.ticket_attachment where org = $1', [ORG])
    await pool.query('delete from aftersales.ticket where org = $1', [ORG])
    await pool.query('delete from data.dim_settlement_order_line where org = $1', [ORG])
    await pool.query('delete from aftersales.employee_store where org = $1', [ORG])
    await pool.query('delete from aftersales.employee where org = $1', [ORG])
    await pool.query('delete from data.dim_item where org = $1', [ORG])
    await pool.query('delete from data.dim_branch where org = $1', [ORG])
    expect(pool.ended, '池在本 afterAll 之前已被 end——有别的钩子提前收摊').toBe(false)
    await pool.end().catch(() => {})
  })

  it('夹具自检：alice 的已审批档案与门店关联存在（后续用例的前提）', async () => {
    const r = await pool.query(
      `select e.open_id, s.store_code
         from aftersales.employee e
         join aftersales.employee_store s on s.org = e.org and s.employee_id = e.id
        where e.org = $1 and e.approve_status = 'approved'`,
      [ORG],
    )
    expect(r.rows.map((x: { open_id: string; store_code: string }) => `${x.open_id}:${x.store_code}`).sort())
      .toEqual(['openid-alice:S01', 'openid-bob:S01', 'openid-carol:S01', 'openid-mba:S01', 'openid-mbb:S01'])
  })

  const submit = (app: typeof appGuest, body: Record<string, unknown>) =>
    app.request('/guest/tickets', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

  const validBody = (clientRequestId: string) => ({
    clientRequestId,
    storeCode: 'S01',
    itemCode: 'I001',
    orderNo: 'MO3120992607050085',
    lineKey: '0',
    damageQuantity: 30,
    remark: '摔坏了',
  })

  /** 2026-11-26（#2884）：处理必须带 opinion + watermarkAt；remark 不再由处理写入。
   *  2026-11-28：提报规范性 submissionQuality 也必填（管理端字段，门店侧不可见）。 */
  const processBody = (extra: Record<string, unknown>) => ({
    opinion: '处理意见', watermarkAt: '2026-11-26', submissionQuality: 'normal', ...extra,
  })

  it('访客提交工单 ⇒ 201，引用与冻结价被【快照】下来，状态 pending、金额类型暂空', async () => {
    const res = await submit(appGuest, validBody('req-snap'))
    expect(res.status).toBe(201)
    const body = (await res.json()) as { id: number; code: string; status: string }
    expect(body.status).toBe('pending')
    expect(body.code).toMatch(/^AS-\d{8}$/)

    const row = await pool.query(
      `select product_name, store_name, product_code, store_code,
              settlement_source, settlement_order_no, settlement_item_code, settlement_line_key,
              settlement_price_minor, settlement_bizday::text as settlement_bizday,
              damage_quantity, basic_quantity,
              amount_type, amount_minor, submitter_openid
         from aftersales.ticket where org = $1 and id = $2`,
      [ORG, body.id],
    )
    expect(row.rows[0]).toMatchObject({
      product_name: '测试商品',
      store_name: '测试门店',
      product_code: 'I001',
      store_code: 'S01',
      settlement_source: 'transfer',
      settlement_order_no: 'MO3120992607050085',
      settlement_item_code: 'I001',
      settlement_line_key: '0',
      settlement_price_minor: '500', // ← pg 把 bigint 返回成字符串，别按 number 断言
      amount_type: null,
      amount_minor: '0',
      submitter_openid: 'openid-alice',
    })
    expect(row.rows[0].settlement_bizday).not.toBeNull()
    // 2026-11-26（#2884）：建单时把结算行数量冻进 basic_quantity（夹具 MO 行 quantity = 30）。
    expect(Number(row.rows[0].damage_quantity)).toBe(30)
    expect(Number(row.rows[0].basic_quantity)).toBe(30)
  })

  it('【P0 回归】中文自然键（乐檬真实形状）：门店「凤庆01」+ 中文商品码能正常提单（#2795）', async () => {
    // 生产实测 364/374 门店 code 含中文（「凤庆01」「万科学府」…），商品 31 个含中文。
    // 旧 `[0-9A-Za-z_-]` 白名单 ⇒ 这些门店提单恒 400 INVALID_BODY；夹具全用 'S01'/'I001'
    // 这类 ASCII，所以从没拦住。本用例的夹具**就是真机形状**。
    const CN_STORE = '凤庆01'
    // 归属执法：alice 必须有该店资格（用例末尾回收）
    await pool.query(
      `insert into aftersales.employee_store(org, employee_id, store_code)
       select $1, id, $2 from aftersales.employee where org = $1 and open_id = 'openid-alice'`,
      [ORG, CN_STORE],
    )
    const CN_ITEM = '瓜瓜乐海沙脆蜜'
    const CN_ORDER = 'MO3120992607050086'
    await pool.query(
      `insert into data.dim_branch(org, code, name, enable, source_book, snapshot)
       values ($1, $2, '临沧凤庆1店', true, '3120', current_date)`,
      [ORG, CN_STORE],
    )
    await pool.query(
      `insert into data.dim_item(org, item_code, name, sale_cease, source_book, snapshot)
       values ($1, $2, '瓜瓜乐海沙脆蜜', false, '3120', current_date)`,
      [ORG, CN_ITEM],
    )
    await pool.query(
      `insert into data.dim_settlement_order_line(
         org, source, store_code, store_name, order_no, order_bizday, order_time,
         item_code, item_name, line_key, quantity, money, price_minor)
       values ($1,'transfer',$2,'临沧凤庆1店',$3,current_date - 1,'2026-10-07 11:07:31',
               $4,'瓜瓜乐海沙脆蜜','0',10,7500,750)`,
      [ORG, CN_STORE, CN_ORDER, CN_ITEM],
    )

    const res = await submit(appGuest, {
      clientRequestId: 'req-cn-natural-key',
      storeCode: CN_STORE,
      itemCode: CN_ITEM,
      orderNo: CN_ORDER,
      lineKey: '0',
      damageQuantity: 1,
    })
    const payload = (await res.json()) as { id?: number; error?: string }
    expect({ status: res.status, payload }, `中文自然键提交被拒：${JSON.stringify(payload)}`).toMatchObject({ status: 201 })
    const id = payload.id as number
    const row = await pool.query<{ store_code: string; product_code: string }>(
      'select store_code, product_code from aftersales.ticket where org = $1 and id = $2',
      [ORG, id],
    )
    expect(row.rows[0]).toMatchObject({ store_code: CN_STORE, product_code: CN_ITEM })

    // 清理本用例夹具（其他用例假设只有 S01/S99/I001）
    await pool.query('delete from data.dim_settlement_order_line where org = $1 and store_code = $2', [ORG, CN_STORE])
    await pool.query('delete from data.dim_item where org = $1 and item_code = $2', [ORG, CN_ITEM])
    await pool.query('delete from data.dim_branch where org = $1 and code = $2', [ORG, CN_STORE])
    await pool.query('delete from aftersales.employee_store where org = $1 and store_code = $2', [ORG, CN_STORE])
  })

  it('★ #3321 门店 canonical 键（账套:源编码）可提单，键与店名按账套落库', async () => {
    const KEY = '64188:永仁01'
    const ORDER = 'MO3120992607050087'
    await pool.query(
      `insert into data.dim_branch(org, code, branch_code, name, enable, source_book, snapshot)
       values ($1, $2, '永仁01', '品品甜楚雄永仁1店', true, '64188', current_date)`,
      [ORG, KEY],
    )
    await pool.query(
      `insert into data.dim_settlement_order_line(
         org, source, store_code, store_name, order_no, order_bizday, order_time,
         item_code, item_name, line_key, quantity, money, price_minor)
       values ($1,'transfer',$2,'品品甜楚雄永仁1店',$3,current_date - 1,'2026-10-07 11:07:31',
               'I001','测试商品','0',10,1500,500)`,
      [ORG, KEY, ORDER],
    )
    await pool.query(
      `insert into aftersales.employee_store(org, employee_id, store_code)
       select $1, id, $2 from aftersales.employee where org = $1 and open_id = 'openid-alice'`,
      [ORG, KEY],
    )
    try {
      const res = await submit(appGuest, {
        ...validBody('req-canonical-key'),
        storeCode: KEY,
        orderNo: ORDER,
      })
      const payload = (await res.json()) as { id?: number; error?: string }
      expect({ status: res.status, payload }, `canonical 键提交被拒：${JSON.stringify(payload)}`).toMatchObject({ status: 201 })
      const row = await pool.query<{ store_code: string; store_name: string }>(
        'select store_code, store_name from aftersales.ticket where org = $1 and id = $2',
        [ORG, payload.id],
      )
      expect(row.rows[0]).toEqual({ store_code: KEY, store_name: '品品甜楚雄永仁1店' })
    } finally {
      await pool.query('delete from data.dim_settlement_order_line where org = $1 and store_code = $2', [ORG, KEY])
      await pool.query('delete from data.dim_branch where org = $1 and code = $2', [ORG, KEY])
      await pool.query('delete from aftersales.employee_store where org = $1 and store_code = $2', [ORG, KEY])
    }
  })

  it('【2026-11-25 归属执法】只能提自己有资格的门店：未注册 ⇒ 403；别人的店 ⇒ 403；本店 ⇒ 201', async () => {
    const affilOf = async (res: Response) => {
      const { id } = (await res.json()) as { id: number }
      const r = await pool.query<{ store_affiliation: string | null }>(
        'select store_affiliation from aftersales.ticket where org = $1 and id = $2', [ORG, id])
      return r.rows[0].store_affiliation
    }

    // ① 完全未注册（nobody 无 employee 行）⇒ 403，不是「照提但标记 unregistered」
    const r1 = await submit(appGuestNobody, validBody('req-authz-0'))
    expect(r1.status).toBe(403)
    expect(((await r1.json()) as { error: string }).error).toBe('STORE_NOT_AUTHORIZED')

    // ② 已注册但门店不在其资格集合 ⇒ 403（**只动 alice 的行**，别碰其他用例的夹具）
    await pool.query(
      `delete from aftersales.employee_store
        where org = $1 and employee_id = (select id from aftersales.employee where org = $1 and open_id = 'openid-alice')`,
      [ORG])
    await pool.query(
      `insert into aftersales.employee_store(org, employee_id, store_code)
       select $1, id, 'S02' from aftersales.employee where org = $1 and open_id = 'openid-alice'`, [ORG])
    const r2 = await submit(appGuest, validBody('req-authz-1'))
    expect(r2.status).toBe(403)

    // ③ 门店在其集合内 ⇒ 201，快照恒 matched（恢复 alice 到 S01）
    await pool.query(
      `delete from aftersales.employee_store
        where org = $1 and employee_id = (select id from aftersales.employee where org = $1 and open_id = 'openid-alice')`,
      [ORG])
    await pool.query(
      `insert into aftersales.employee_store(org, employee_id, store_code)
       select $1, id, 'S01' from aftersales.employee where org = $1 and open_id = 'openid-alice'`, [ORG])
    const r3 = await submit(appGuest, validBody('req-authz-2'))
    expect(r3.status).toBe(201)
    expect(await affilOf(r3)).toBe('matched')
  })

  it('挂原单取价 fail-closed：行不存在 ⇒ 400 PRICE_NOT_FOUND；串店引用 ⇒ 400 ORDER_STORE_MISMATCH', async () => {
    // ① 该店该商品没有这张单 ⇒ 400（不 fallback 档案价、不取 0）
    const missing = await submit(appGuest, { ...validBody('req-missing'), orderNo: 'MO0000000000000001' })
    expect(missing.status).toBe(400)
    expect(((await missing.json()) as { error: string }).error).toBe('PRICE_NOT_FOUND')

    // ② 单行存在但 store_code ≠ 提交门店（WO 行挂 S99，提交 S01）⇒ 防串店引用
    const cross = await submit(appGuest, { ...validBody('req-cross'), orderNo: 'WO3120992609180055' })
    expect(cross.status).toBe(400)
    expect(((await cross.json()) as { error: string }).error).toBe('ORDER_STORE_MISMATCH')
  })

  it('GET /guest/settlement-orders：按店列近期结算单、按单分组；缺 storeCode ⇒ 400', async () => {
    const res = await appGuest.request('/guest/settlement-orders?storeCode=S01')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      orders: {
        orderNo: string; source: string; bizday: string
        lines: { itemCode: string; lineKey: string; priceMinor: number; unitName: string | null }[]
      }[]
    }
    const mo = body.orders.find((o) => o.orderNo === 'MO3120992607050085')
    expect(mo, 'S01 应看到 MO 行').toBeDefined()
    expect(mo!.source).toBe('transfer')
    // unitName（2026-12-02）：选行后展示基本单位；夹具 MO 行 item_unit='箱'
    // lotNo（2026-12-17）：选单页按批次挑——每行带批次号（空串=无批次）
    expect(mo!.lines[0]).toMatchObject({ itemCode: 'I001', lineKey: '0', priceMinor: 500, unitName: '箱', lotNo: 'LOT-A、LOT-B' })

    const noStore = await appGuest.request('/guest/settlement-orders')
    expect(noStore.status).toBe(400)
  })

  it('GET /guest/settlement-orders：默认近 30 天；q / all=1 查全历史（#3340）', async () => {
    const orderNo = 'MO3120992401010001'
    const oldItem = 'I-OLD-1'
    await pool.query(
      `insert into data.dim_settlement_order_line(
         org, source, store_code, store_name, order_no, order_bizday, order_time,
         item_code, item_name, lot_no, item_unit, line_key, quantity, money, price_minor)
       values ($1,'transfer','S01','测试门店',$2,current_date - 200,'2024-01-01 10:00:00',
               $3,'历史测试商品','','件','0',1,10,1000)`,
      [ORG, orderNo, oldItem],
    )
    try {
      const getOrders = async (qs: string) => {
        const res = await appGuest.request(`/guest/settlement-orders?${qs}`)
        expect(res.status, qs).toBe(200)
        return ((await res.json()) as {
          orders: { orderNo: string; bizday: string; lines: { itemCode: string; priceMinor: number }[] }[]
        }).orders
      }
      // 默认（无 q/all）：保持近 30 天，历史单不出现
      expect((await getOrders('storeCode=S01')).find((o) => o.orderNo === orderNo)).toBeUndefined()
      // 单号前缀搜索 ⇒ 全历史命中
      const byNo = (await getOrders(`storeCode=S01&q=${orderNo.slice(0, 14)}`)).find((o) => o.orderNo === orderNo)
      expect(byNo).toBeDefined()
      expect(byNo!.lines[0]).toMatchObject({ itemCode: oldItem, priceMinor: 1000 })
      // 商品名搜索 ⇒ 全历史命中
      expect((await getOrders(`storeCode=S01&q=${encodeURIComponent('历史测试')}`))
        .find((o) => o.orderNo === orderNo)).toBeDefined()
      // 商品编码前缀搜索 ⇒ 全历史命中
      expect((await getOrders('storeCode=S01&q=I-OLD')).find((o) => o.orderNo === orderNo)).toBeDefined()
      // 选中搜索命中的历史商品后拉该商品全历史单（all=1，仍可带 itemCode）
      expect((await getOrders(`storeCode=S01&itemCode=${oldItem}&all=1`))
        .find((o) => o.orderNo === orderNo)).toBeDefined()
    } finally {
      await pool.query('delete from data.dim_settlement_order_line where org = $1 and order_no = $2', [ORG, orderNo])
    }
  })

  it('按批次拆行（2026-12-17）：同单同商品两批 ⇒ 两条可用行，各行带批次号；用第二批次行提交冻结该批数量/单价/批次', async () => {
    const orderNo = 'MO3120992612090105'
    await pool.query(
      `insert into data.dim_settlement_order_line(
         org, source, store_code, store_name, order_no, order_bizday, order_time,
         item_code, item_name, lot_no, item_unit, line_key, quantity, money, price_minor)
       values
         ($1,'transfer','S01','测试门店',$2,current_date - 1,'2026-12-09 17:07:21',
          'I001','测试商品','20261208144白二带','公斤','0-bbbbbbbbbbbb',21,735,3500),
         ($1,'transfer','S01','测试门店',$2,current_date - 1,'2026-12-09 17:07:21',
          'I001','测试商品','20261209150白二带','公斤','0-aaaaaaaaaaaa',21,735,3500)`,
      [ORG, orderNo],
    )
    try {
      const res = await appGuest.request(`/guest/settlement-orders?storeCode=S01&itemCode=I001`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        orders: { orderNo: string; lines: { lotNo: string; lineKey: string; quantity: number; priceMinor: number; unitName: string }[] }[]
      }
      const ord = body.orders.find((o) => o.orderNo === orderNo)
      expect(ord).toBeDefined()
      // 同一单号出现两条 = 两个批次（移动端一行一选据此展开）
      expect(ord!.lines).toHaveLength(2)
      // 按 lot_no 排序 ⇒ 20261208144 在前
      expect(ord!.lines.map((l) => l.lotNo)).toEqual(['20261208144白二带', '20261209150白二带'])
      expect(ord!.lines[0]).toMatchObject({ lineKey: '0-bbbbbbbbbbbb', quantity: 21, priceMinor: 3500, unitName: '公斤' })

      // 选第二批次提交 ⇒ 冻结该批次的数量（21 而不是 42）、单价、批次号
      const sub = await submit(appGuest, {
        ...validBody('req-per-lot'),
        orderNo,
        lineKey: '0-aaaaaaaaaaaa',
        damageQuantity: 2.11,
      })
      expect(sub.status).toBe(201)
      const { id } = (await sub.json()) as { id: number }
      const row = await pool.query(
        `select settlement_lot_no, settlement_line_key, basic_quantity, settlement_price_minor, damage_quantity
           from aftersales.ticket where org = $1 and id = $2`, [ORG, id])
      expect(row.rows[0]).toMatchObject({
        settlement_lot_no: '20261209150白二带',
        settlement_line_key: '0-aaaaaaaaaaaa',
        basic_quantity: '21.000000',
        settlement_price_minor: '3500',
      })
      expect(Number(row.rows[0].damage_quantity)).toBeCloseTo(2.11)
    } finally {
      await pool.query(`delete from aftersales.ticket where org = $1 and client_request_id = $2`, [ORG, 'req-per-lot'])
      await pool.query(`delete from data.dim_settlement_order_line where org = $1 and order_no = $2`, [ORG, orderNo])
    }
  })

  it('幂等：同 clientRequestId 二次提交 ⇒ 返回【同一张】工单，且不新增行', async () => {
    const first = await submit(appGuest, validBody('req-idem'))
    const second = await submit(appGuest, validBody('req-idem'))
    expect(second.status).toBe(200)
    const a = (await first.json()) as { id: number }
    const b = (await second.json()) as { id: number }
    expect(b.id).toBe(a.id)
    const cnt = await pool.query(
      'select count(*)::int as n from aftersales.ticket where org = $1 and client_request_id = $2',
      [ORG, 'req-idem'],
    )
    expect(cnt.rows[0].n).toBe(1)
  })

  it('跨店不可见：alice（S01）提交的，bob（S02）看不到；同店 carol 看得到（2026-11-25 按门店口径）', async () => {
    // bob 移到 S02：验「跨店不可见」
    await pool.query(
      `update aftersales.employee_store set store_code = 'S02'
        where org = $1 and employee_id = (select id from aftersales.employee where org = $1 and open_id = 'openid-bob')`,
      [ORG])
    // S02 需要存在于 dim_branch（可见性按 store_code 过滤，不校验存在性，但保持夹具真实）
    await pool.query(
      `insert into data.dim_branch(org, code, name, enable, source_book, snapshot)
       values ($1,'S02','隔壁门店',true,'3120',current_date) on conflict do nothing`, [ORG])

    const created = await submit(appGuest, validBody('req-private'))
    const { id } = (await created.json()) as { id: number }

    const bobList = await appGuestBob.request('/guest/tickets')
    const bobBody = (await bobList.json()) as { items: { id: number }[] }
    expect(bobBody.items.some((t) => t.id === id)).toBe(false)

    const bobDetail = await appGuestBob.request(`/guest/tickets/${id}`)
    expect(bobDetail.status).toBe(404)
    // 同形：不存在的 id 也是 404（不泄露"存在但不在你门店"）
    const ghost = await appGuestBob.request('/guest/tickets/999999999')
    expect(ghost.status).toBe(404)

    // 同店 carol 看得到（新语义的核心）
    const carolList = await appGuestCarol.request('/guest/tickets')
    const carolBody = (await carolList.json()) as { items: { id: number }[] }
    expect(carolBody.items.some((t) => t.id === id)).toBe(true)
    const carolDetail = await appGuestCarol.request(`/guest/tickets/${id}`)
    expect(carolDetail.status).toBe(200)

    // 复原：bob 回到 S01，避免污染后续用例
    await pool.query(
      `delete from aftersales.employee_store
        where org = $1 and employee_id = (select id from aftersales.employee where org = $1 and open_id = 'openid-bob')`, [ORG])
    await pool.query(
      `insert into aftersales.employee_store(org, employee_id, store_code)
       select $1, id, 'S01' from aftersales.employee where org = $1 and open_id = 'openid-bob'`, [ORG])
    expect(await bobDetail.text()).toBe(await ghost.text())
  })

  it('管理端看不到别的 org 的工单（租户隔离）', async () => {
    const other = makeIdentity({ orgId: OTHER_ORG, scopes: ['aftersales:manage'] })
    const res = await buildTestApp(mod, other, ctx).request('/tickets')
    const body = (await res.json()) as { items: { id: number }[]; total: number }
    expect(body.total).toBe(0)
    expect(body.items).toEqual([])
  })

  it('ratio 处理 ⇒ completed、服务端按规则算出金额（不信前端传来的任何金额）', async () => {
    const created = await submit(appGuest, validBody('req-ratio'))
    const { id } = (await created.json()) as { id: number }

    const res = await appManage.request(`/tickets/${id}/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // 刻意塞一个 amountMinor 想让服务端采信——ratio 路必须无视它
      body: JSON.stringify(processBody({ amountType: 'ratio', refundRatio: 0.1, amountMinor: 999999 })),
    })
    expect(res.status).toBe(200)

    const row = await pool.query(
      'select status, amount_type, amount_minor, refund_ratio, processed_at from aftersales.ticket where org = $1 and id = $2',
      [ORG, id],
    )
    // (30 − 30×0.1) × 500 分 = 13500 分——单价来源 = settlement_price_minor（500）；
    // 2026-11-26 起 basic_quantity 在建单时冻结结算行数量（本夹具 = 30）⇒ 比例真正生效
    // （旧行为是 basic_quantity 恒 0，比例项退化为 no-op）。
    expect(row.rows[0]).toMatchObject({
      status: 'completed',
      amount_type: 'ratio',
      amount_minor: '13500',
      refund_ratio: '0.1000',
    })
    expect(row.rows[0].processed_at).not.toBeNull()

    // 审计（评审 P0-2）：写钱必须留痕——action/target/金额变迁/操作人
    const audit = await pool.query(
      `select actor, action, target, detail from aftersales.audit
        where org = $1 and action = 'ticket.process' and target = $2`,
      [ORG, String(id)],
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0]).toMatchObject({ actor: manage.userId, action: 'ticket.process' })
    expect(audit.rows[0].detail).toMatchObject({
      fromStatus: 'pending', toStatus: 'completed', amountType: 'ratio', amountMinor: 13500,
      watermarkAt: '2026-11-26',
    })
  })

  it('提报规范性只存管理端：访客列表/详情都不返回该字段（对门店侧隐藏）', async () => {
    const created = await submit(appGuest, validBody('req-quality'))
    const { id } = (await created.json()) as { id: number }

    const proc = await appManage.request(`/tickets/${id}/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(processBody({ amountType: 'reject', submissionQuality: 'false_claim' })),
    })
    expect(proc.status).toBe(200)

    const detail = (await (await appGuest.request(`/guest/tickets/${id}`)).json()) as Record<string, unknown>
    expect(detail).not.toHaveProperty('submission_quality')
    expect(detail).not.toHaveProperty('submissionQuality')
    // 2026-12-02：门店侧详情要展示「售后意见」和「基本单位」（用户明确要求），提报规范性仍隐藏。
    expect(detail.opinion).toBe('处理意见')
    expect(detail.settlement_unit).toBe('箱')

    const list = (await (await appGuest.request('/guest/tickets')).json()) as {
      items: Array<Record<string, unknown> & { id: number }>
    }
    const item = list.items.find((x) => x.id === id)!
    expect(item).not.toHaveProperty('submission_quality')
    expect(item).not.toHaveProperty('submissionQuality')

    // 管理端读得到（同一条数据，只是面向不同）
    const admin = (await (await appManage.request(`/tickets/${id}`)).json()) as { submissionQuality?: string }
    expect(admin.submissionQuality).toBe('false_claim')
  })

  it('建单冻结结算行批次号/单位：管理端可见批次；访客侧可见单位、不见批次', async () => {
    const created = await submit(appGuest, validBody('req-lot-unit'))
    const { id } = (await created.json()) as { id: number }

    const admin = (await (await appManage.request(`/tickets/${id}`)).json()) as {
      settlement_lot_no?: string
      settlement_unit?: string | null
      basic_quantity?: number
    }
    expect(admin).toMatchObject({
      settlement_lot_no: 'LOT-A、LOT-B', settlement_unit: '箱', basic_quantity: 30,
    })

    const guest = (await (await appGuest.request(`/guest/tickets/${id}`)).json()) as Record<string, unknown>
    // 批次号仍是管理端字段；单位按 2026-12-02 需求对门店侧可见（提单/详情展示基本单位）。
    expect(guest).not.toHaveProperty('settlement_lot_no')
    expect(guest.settlement_unit).toBe('箱')
  })

  it('「关联订单」读挂原单号（#3307）：related_order 落库为空，管理端/访客端读到的都是结算单号', async () => {
    const created = await submit(appGuest, validBody('req-related-order'))
    const { id } = (await created.json()) as { id: number }

    // 落库形态 = 生产现状（2026-12-18 实测 39/39）：related_order 空串，单号在 settlement_order_no
    const row = await pool.query(
      'select related_order, settlement_order_no from aftersales.ticket where org = $1 and id = $2',
      [ORG, id],
    )
    expect(row.rows[0]).toEqual({ related_order: '', settlement_order_no: 'MO3120992607050085' })

    const admin = (await (await appManage.request(`/tickets/${id}`)).json()) as Record<string, unknown>
    expect(admin.related_order).toBe('MO3120992607050085')

    const guestDetail = (await (await appGuest.request(`/guest/tickets/${id}`)).json()) as Record<string, unknown>
    expect(guestDetail.related_order).toBe('MO3120992607050085')

    const list = (await (await appGuest.request('/guest/tickets')).json()) as {
      items: Array<Record<string, unknown> & { id: number }>
    }
    expect(list.items.find((x) => x.id === id)?.related_order).toBe('MO3120992607050085')
  })

  it('管理端详情带出库时间（#3307）：按冻结的自然键关联取价面的 order_out_time', async () => {
    const created = await submit(appGuest, validBody('req-out-time'))
    const { id } = (await created.json()) as { id: number }

    const admin = (await (await appManage.request(`/tickets/${id}`)).json()) as Record<string, unknown>
    // 夹具：制单 2026-10-07 11:07:31，审核 15:20:00 —— 出库时间必须是**审核**那一列
    expect(admin.settlement_out_time).toBe('2026-10-07 15:20:00')
    expect(admin.settlementOutTime).toBe('2026-10-07 15:20:00')

    // 出库时间只给管理端：访客详情不带该键（提单页也不展示出库时间）
    const guest = (await (await appGuest.request(`/guest/tickets/${id}`)).json()) as Record<string, unknown>
    expect(guest).not.toHaveProperty('settlement_out_time')
    expect(guest).not.toHaveProperty('settlementOutTime')

    // 取价面里没有该行（源单消失 / 面未发布）⇒ 管理端为 null，不是 500
    await pool.query('update aftersales.ticket set settlement_line_key = $3 where org = $1 and id = $2', [ORG, id, 'no-such-key'])
    const missing = (await (await appManage.request(`/tickets/${id}`)).json()) as Record<string, unknown>
    expect(missing.settlement_out_time).toBeNull()
  })

  it('reject 处理 ⇒ cancelled、金额强制 0', async () => {
    const created = await submit(appGuest, validBody('req-reject'))
    const { id } = (await created.json()) as { id: number }
    const res = await appManage.request(`/tickets/${id}/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(processBody({ amountType: 'reject' })),
    })
    expect(res.status).toBe(200)
    const row = await pool.query(
      'select status, amount_type, amount_minor, refund_ratio from aftersales.ticket where org = $1 and id = $2',
      [ORG, id],
    )
    expect(row.rows[0]).toMatchObject({
      status: 'cancelled',
      amount_type: 'reject',
      amount_minor: '0',
      refund_ratio: null,
    })
  })

  it('重复处理同一张工单 ⇒ 允许二次编辑（2026-12-03 起）', async () => {
    const created = await submit(appGuest, validBody('req-double'))
    const { id } = (await created.json()) as { id: number }
    const first = await appManage.request(`/tickets/${id}/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(processBody({ amountType: 'reject', opinion: '第一次' })),
    })
    expect(first.status).toBe(200)
    const second = await appManage.request(`/tickets/${id}/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(processBody({ amountType: 'reject', opinion: '第二次' })),
    })
    // 已处理不再是终态：第二次按「编辑」处理，落最新意见。
    expect(second.status).toBe(200)
    const row = await pool.query('select status, opinion from aftersales.ticket where org = $1 and id = $2', [ORG, id])
    expect(row.rows[0]).toMatchObject({ status: 'cancelled', opinion: '第二次' })
  })

  it('商品已停售仍可提交（售后针对历史结算行，2026-12-03）', async () => {
    await pool.query(
      `insert into data.dim_item(org, item_code, name, sale_cease, source_book, snapshot)
       values ($1, 'I-STOP', '停售商品', true, '3120', current_date)`, [ORG])
    await pool.query(
      `insert into data.dim_settlement_order_line(
         org, source, store_code, store_name, order_no, order_bizday, order_time,
         item_code, item_name, lot_no, item_unit, line_key, quantity, money, price_minor)
       values ($1,'transfer','S01','测试门店','MO3120992612030099',current_date - 1,null,
               'I-STOP','停售商品','','箱','0',5,500,100)`, [ORG])
    const res = await submit(appGuest, {
      ...validBody('req-ceased'), itemCode: 'I-STOP', orderNo: 'MO3120992612030099',
    })
    expect(res.status).toBe(201)
  })

  it('处理不存在的工单 ⇒ 404', async () => {
    const res = await appManage.request('/tickets/999999999/process', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(processBody({ amountType: 'reject' })),
    })
    expect(res.status).toBe(404)
  })

  it('非法处理体（比例越界 / 固定额非整数）⇒ 400，且工单保持 pending', async () => {
    const created = await submit(appGuest, validBody('req-badbody'))
    const { id } = (await created.json()) as { id: number }
    const bad = await appManage.request(`/tickets/${id}/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(processBody({ amountType: 'ratio', refundRatio: 1.5 })),
    })
    expect(bad.status).toBe(400)
    const row = await pool.query('select status from aftersales.ticket where org = $1 and id = $2', [ORG, id])
    expect(row.rows[0].status).toBe('pending')
  })

  it('管理端列表按状态筛选 + 分页，只回本 org', async () => {
    const res = await appManage.request('/tickets?status=pending&page=1&size=2')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: unknown[]; total: number; page: number; size: number }
    expect(body.page).toBe(1)
    expect(body.size).toBe(2)
    expect(body.items.length).toBeLessThanOrEqual(2)
    expect(body.total).toBeGreaterThan(0)
  })

  it('size 超上界被夹到 100（防止一次拉全表）', async () => {
    const res = await appManage.request('/tickets?size=99999')
    const body = (await res.json()) as { size: number }
    expect(body.size).toBe(100)
  })

  // ── 修复轮 1/5（裁决 B）：访客列表此前【内联】算 page/size、不做整数守卫 ──
  // 非法值直接落进 pg 的 limit/offset 参数位 ⇒ 22P02 ⇒ 500。以下用例先红后绿。
  it('【回归】访客列表：?page=1.5&size=1 ⇒ 200（不是 500），回显整数 1/1', async () => {
    const res = await appGuest.request('/guest/tickets?page=1.5&size=1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { page: number; size: number }
    expect(body.page).toBe(1)
    expect(body.size).toBe(1)
  })

  it('【回归】访客列表：其余非法分页形状一律 200，且回显必为整数（不得回显 2.5/Infinity）', async () => {
    for (const qs of ['page=2.5&size=3', 'page=Infinity&size=20', 'size=1.5', 'page=2.5', 'size=abc']) {
      const res = await appGuest.request(`/guest/tickets?${qs}`)
      expect(res.status, `?${qs} 应为 200`).toBe(200)
      const body = (await res.json()) as { page: number; size: number }
      expect(Number.isInteger(body.page), `?${qs} 的 page 应为整数，实为 ${body.page}`).toBe(true)
      expect(Number.isInteger(body.size), `?${qs} 的 size 应为整数，实为 ${body.size}`).toBe(true)
      expect(body.page).toBeGreaterThanOrEqual(1)
      expect(body.size).toBeGreaterThanOrEqual(1)
    }
  })

  it('【回归】?size=-5：管理端与访客端必须回同一个值（一份常量 + 一份解析，不许漂移）', async () => {
    const guestRes = await appGuest.request('/guest/tickets?size=-5')
    const manageRes = await appManage.request('/tickets?size=-5')
    expect(guestRes.status).toBe(200)
    expect(manageRes.status).toBe(200)
    const guestBody = (await guestRes.json()) as { size: number }
    const manageBody = (await manageRes.json()) as { size: number }
    // 计划既定口径：非法值【回落默认值】
    expect(manageBody.size).toBe(20)
    expect(guestBody.size).toBe(manageBody.size)
  })

  // ── 修复轮 1/5（裁决 C）：列缺席 ⇒ 别名字段缺席，不得替「没查的列」编造 null ──
  // 访客列表是有意的【窄 SELECT】（不含 product_id / store_id / refund_ratio），而
  // normalizeTicketRow 曾无条件映射这三列：productId/storeId 变 Number(undefined)=NaN 被
  // JSON.stringify 写成 null，refundRatio 走 toRatioOrNull(undefined) → null。后者最重：
  // T4 契约里 refundRatio:null 的语义是「fixed/reject 路，没有比例」（domain/ticket.ts）
  // ⇒ 访客端把「按 0.1235 赔 8825 分」显示成与「驳回、无比例」同形。
  it('【回归】ratio 工单：访客列表没 SELECT 的三列不得被编造成 null，管理端/详情仍是真值', async () => {
    const created = await submit(appGuest, validBody('req-alias-ratio'))
    const { id } = (await created.json()) as { id: number }
    const proc = await appManage.request(`/tickets/${id}/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(processBody({ amountType: 'ratio', refundRatio: 0.1235 })),
    })
    expect(proc.status).toBe(200)

    const guestList = (await (await appGuest.request('/guest/tickets?size=100')).json()) as {
      items: Record<string, unknown>[]
    }
    const manageList = (await (await appManage.request('/tickets?size=100')).json()) as {
      items: Record<string, unknown>[]
    }
    const detail = (await (await appGuest.request(`/guest/tickets/${id}`)).json()) as Record<string, unknown>
    const li = guestList.items.find((i) => i.id === id)
    const mi = manageList.items.find((i) => i.id === id)
    expect(li, `访客列表里应有工单 ${id}`).toBeDefined()
    expect(mi, `管理端列表里应有工单 ${id}`).toBeDefined()

    // ① 访客列表：这三列不在 SELECT 里 ⇒ 别名字段【必须缺席】（`'键' in item === false`）。
    //    这是本轮 F2 的正主——修前这里是 `refundRatio:null` / `productId:null`。
    expect('refundRatio' in li!).toBe(false)
    expect('productId' in li!).toBe(false)
    expect('storeId' in li!).toBe(false)

    // ② 缺席为何无害：访客仍能靠金额类型/金额判别「按比例赔」——缺席的不是判别依据。
    //    注意键名：本接口的金额类型就是 snake_case 的 `amount_type`（normalizeTicketRow 只给
    //    amount_minor 起了 camelCase 别名，没给 amount_type 起），故按【实际契约】断言。
    expect(li!.amount_type).toBe('ratio')
    expect(li!.amountMinor).toBe(13148)

    // ③ 对照：访客详情是宽 SELECT，必须给出真值（修前就正确，别弱化）。
    expect(detail.refundRatio).toBe(0.1235)
    expect(detail.product_code).toBe('I001')
    expect(detail.store_code).toBe('S01')

    // ④ 管理端列表也是宽 SELECT ⇒ 必须仍是真值（钉住「没把管理端一起弄成缺席」）。
    expect(mi!.refundRatio).toBe(0.1235)
    expect(mi!.product_code).toBe('I001')
  })

  it('【回归】reject 工单：null 的语义必须保住（详情 + 管理端列表），访客列表该键必然缺席', async () => {
    const created = await submit(appGuest, validBody('req-alias-reject'))
    const { id } = (await created.json()) as { id: number }
    const proc = await appManage.request(`/tickets/${id}/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(processBody({ amountType: 'reject' })),
    })
    expect(proc.status).toBe(200)

    const manageList = (await (await appManage.request('/tickets?size=100')).json()) as {
      items: Record<string, unknown>[]
    }
    const detail = (await (await appGuest.request(`/guest/tickets/${id}`)).json()) as Record<string, unknown>
    const mi = manageList.items.find((i) => i.id === id)
    expect(mi, `管理端列表里应有工单 ${id}`).toBeDefined()

    // 列【在场且为 null】⇒ 别名必须是 null（**不是缺席**）：这就是 fixed/reject 路的表达。
    expect('refundRatio' in detail).toBe(true)
    expect(detail.refundRatio).toBeNull()
    expect('refundRatio' in mi!).toBe(true)
    expect(mi!.refundRatio).toBeNull()

    // 访客列表（窄 SELECT）不含该列 ⇒ 键必然缺席，故这里【不】断言该键：
    // 断言 null 会假红，断言缺席才是本轮的约定——已在上一张 ratio 工单的用例里钉住。
  })

  // ── 终审修复轮 1（C-1，Critical）：附件认领语句缺【所有权谓词】 ──
  // 修前 ticket-guest.ts 的 `update aftersales.ticket_attachment … where` 只有
  // `org / id = any(…) / client_request_id / ticket_id is null`——**没有 uploader_openid**。
  // 失败场景（终审已端到端实测，那条 UPDATE rowCount=1）：同租户内另一个访客只要把
  // clientRequestId 猜/撞成受害者那一个，就能认领【别人】尚未提交的附件，再经
  // GET /guest/tickets/:id 拿到该附件的 objectKey（配好 ZOS 的真机上还带完整预签名 GET URL），
  // 而受害者侧 total=0、零可观测迹象。被突破的是**授权面**，故定 Critical。
  //
  // 这里【直接用 SQL 造受害者的附件行】而不走 POST /guest/attachments：要的是**精确控制行上
  // 的 storage_ref**（被测端点只会写当前注入的 ref），而本用例要钉的是【认领语句的谓词】。
  // 落库形状与 routes/attachment.ts 的 insert 逐字一致（`storage_ref` 默认 '' = 本列引入前的行）。
  const seedAttachment = async (
    clientRequestId: string,
    uploaderOpenid: string,
    suffix: string,
    storageRef = '',
  ) => {
    const objectKey = `aftersales/${ORG}/${clientRequestId}/00000000-0000-4000-8000-0000000000${suffix}`
    const res = await pool.query<{ id: string }>(
      `insert into aftersales.ticket_attachment(
         org, ticket_id, client_request_id, object_key, content_type, size_bytes, uploader_openid, storage_ref)
       values ($1, null, $2, $3, 'image/jpeg', 1024, $4, $5) returning id`,
      [ORG, clientRequestId, objectKey, uploaderOpenid, storageRef],
    )
    return { id: Number(res.rows[0].id), objectKey }
  }

  it('【回归·安全 C-1】同租户另一访客用同一 clientRequestId 认领 ⇒ 抢不走别人的附件', async () => {
    const REQ = 'req-c1-shared'
    // 受害者 bob 先传了图、还【没提交工单】——这正是「先传图后提交」的正常时序（spec §2.3）
    const victim = await seedAttachment(REQ, 'openid-bob', 'c1')

    // 攻击者 alice 用【同一个 clientRequestId】提交工单，并把这个 id 列进 attachmentIds
    const attack = await submit(appGuest, { ...validBody(REQ), attachmentIds: [victim.id] })
    expect(attack.status).toBe(201)
    const attackerTicketId = ((await attack.json()) as { id: number }).id

    // ① 库里（最强的一条）：受害者的行【没被认领】，且 uploader 仍是 bob
    const row = await pool.query(
      'select ticket_id, uploader_openid from aftersales.ticket_attachment where org = $1 and id = $2',
      [ORG, victim.id],
    )
    expect(row.rows[0]).toMatchObject({ ticket_id: null, uploader_openid: 'openid-bob' })

    // ② 接口面（泄露面本身）：攻击者的工单详情里【不得】出现受害者的 objectKey
    const detail = (await (await appGuest.request(`/guest/tickets/${attackerTicketId}`)).json()) as {
      attachments: { objectKey: string }[]
    }
    expect(detail.attachments.map((a) => a.objectKey)).not.toContain(victim.objectKey)
    expect(detail.attachments).toEqual([])
  })

  it('【回归·安全 C-1·对照】上传者认领【自己的】附件 ⇒ 仍然认领得到（修复不得误伤正常路径）', async () => {
    const REQ = 'req-c1-own'
    const mine = await seedAttachment(REQ, 'openid-alice', 'c2')

    const res = await submit(appGuest, { ...validBody(REQ), attachmentIds: [mine.id] })
    expect(res.status).toBe(201)
    const ticketId = ((await res.json()) as { id: number }).id

    const row = await pool.query(
      'select ticket_id, uploader_openid from aftersales.ticket_attachment where org = $1 and id = $2',
      [ORG, mine.id],
    )
    expect(Number(row.rows[0].ticket_id)).toBe(ticketId)
    expect(row.rows[0].uploader_openid).toBe('openid-alice')

    const detail = (await (await appGuest.request(`/guest/tickets/${ticketId}`)).json()) as {
      attachments: { objectKey: string }[]
    }
    expect(detail.attachments.map((a) => a.objectKey)).toEqual([mine.objectKey])
  })

  // ── M3c 步 4：单件附件签不出来 ⇒ **只让该项 url 为 null**（降级语义，既有行为） ──
  // 为什么降级在这里正当：工单本身的数据仍然有用，附件拉不到是「降级」不是「失败」
  // （附件专用端点才是 503）。条件是该失败**在日志里显式可见**（deploy-verify §3：
  // 不许用容错掩盖失败）—— 所以下面第二条用例专门钉那条 warn。
  it('【M3c 步 4】某附件 ref 解析不出来 ⇒ 该项 url=null、其余项照常签，工单本身仍 200', async () => {
    const REQ = 'req-ref-ghost-a'
    const good = await seedAttachment(REQ, 'openid-alice', 'g1', TENANT_REF)
    const ghost = await seedAttachment(REQ, 'openid-alice', 'g2', GHOST_REF)

    const created = await submit(appGuest, { ...validBody(REQ), attachmentIds: [good.id, ghost.id] })
    expect(created.status).toBe(201)
    const ticketId = ((await created.json()) as { id: number }).id

    const res = await appGuest.request(`/guest/tickets/${ticketId}`)
    expect(res.status).toBe(200) // ← 降级：工单数据照常可用，**不是** 503
    const body = (await res.json()) as { attachments: { id: number; url: string | null }[] }
    expect(body.attachments).toHaveLength(2)
    const urlOf = new Map(body.attachments.map((a) => [a.id, a.url]))
    expect(urlOf.get(ghost.id)).toBeNull() // 只这一项
    expect(String(urlOf.get(good.id))).toContain('zos.tenant.test') // 其余项照常，且用的是注入配置
  })

  it('【#3324】附件有预览版 ⇒ 工单详情回 previewUrl（指向预览对象），url 仍是原对象；无预览版的 previewUrl 为 null', async () => {
    const REQ = 'req-preview-a'
    const withPreview = await seedAttachment(REQ, 'openid-alice', 'p1', TENANT_REF)
    const plain = await seedAttachment(REQ, 'openid-alice', 'p2', TENANT_REF)
    const created = await submit(appGuest, { ...validBody(REQ), attachmentIds: [withPreview.id, plain.id] })
    expect(created.status).toBe(201)
    const ticketId = ((await created.json()) as { id: number }).id
    const previewKey = `${withPreview.objectKey}.preview.mp4`
    await pool.query(
      `update aftersales.ticket_attachment set content_type='video/mp4', preview_status='ready', preview_object_key=$2, video_codec='hevc'
        where org = $1 and id = $3`, [ORG, previewKey, withPreview.id])

    const body = (await (await appGuest.request(`/guest/tickets/${ticketId}`)).json()) as {
      attachments: { id: number; url: string | null; previewUrl: string | null }[]
    }
    const byId = new Map(body.attachments.map((a) => [a.id, a]))
    expect(byId.get(withPreview.id)!.previewUrl).toContain(previewKey)
    expect(byId.get(withPreview.id)!.url).toContain(withPreview.objectKey)
    expect(byId.get(withPreview.id)!.url).not.toContain('.preview.mp4')
    expect(byId.get(plain.id)!.previewUrl).toBeNull()
  })

  it('【M3c 步 4】ref 解析不出来 ⇒ 服务端留一条 warn（含 org 与 ref，**不含任何凭据**）', async () => {
    const REQ = 'req-ref-ghost-b'
    const ghost = await seedAttachment(REQ, 'openid-alice', 'g3', GHOST_REF_2)
    const created = await submit(appGuest, { ...validBody(REQ), attachmentIds: [ghost.id] })
    const ticketId = ((await created.json()) as { id: number }).id

    // 客户端只会看到「附件打不开」（预签名是本地计算，平台发不出这个错）⇒ 这条 warn 是
    // 该故障在本仓的**唯一信号**，所以要钉住它真的发了出来、且内容安全。
    const spy = vi.spyOn(console, 'warn')
    try {
      const res = await appGuest.request(`/guest/tickets/${ticketId}`)
      expect(res.status).toBe(200)
      const hit = spy.mock.calls.map((a) => String(a[0])).find((m) => m.includes(GHOST_REF_2))
      expect(hit, '应当为解析不出来的 ref 留一条 warn').toBeTruthy()
      expect(hit).toContain(ORG)
      expect(hit).not.toContain(TENANT_CFG.accessKeyId)
      expect(hit).not.toContain(TENANT_CFG.secretAccessKey)
    } finally {
      spy.mockRestore()
    }
  })

  // ── 终审修复轮 1（I-1）：body 参数面的整数上界，**按目标列的列型分档** ──
  // 修前 `z.number().int()` 的 `int` 就是 `Number.isInteger`，而 `Number.isInteger(1e30) === true`
  // ⇒ 越界值直接进 pg 参数位：`|v| ≥ 1e21` 被序列化成指数记法 ⇒ 22P02；低于 1e21 但超列型 ⇒ 22003
  // ⇒ **Hono 兜成 500**。终审实测 8 条路径全 500（含对外访客面）。
  it('【回归 I-1】访客提交 body 的越界/坏形状 ⇒ 400（不是 500），且不落库', async () => {
    // 自然键面（#500）：product_id/store_id 死列化后不再收数字键；新增的 code/单号字段走
    // 发布契约形状（非空、限长、无通配/注入面字符）。integer 列（damage_quantity）上界 = int4。
    const cases: Record<string, unknown>[] = [
      { damageQuantity: 1e30 },
      { damageQuantity: 2147483648 }, // int4 越界 1
      { damageQuantity: Number.MAX_SAFE_INTEGER }, // 是安全整数，却仍超 int4（实测 22003）
      { attachmentIds: [1e30] },
      // 自然键形状：坏码/坏单号/缺键 ⇒ 400（zod 剥未知键，所以旧 productId 键现在是【无害忽略】）
      { storeCode: 'S*01' },
      { itemCode: 'a'.repeat(65) },
      { orderNo: 'XX312099' },
      { orderNo: 'DROP TABLE tickets' },
      { lineKey: 'a'.repeat(33) },
      { storeCode: undefined },
    ]
    for (const [i, patch] of cases.entries()) {
      const req = `req-i1-bad-${i}`
      const res = await submit(appGuest, { ...validBody(req), ...patch })
      expect(res.status, `${JSON.stringify(patch)} 应为 400，实为 ${res.status}`).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe('INVALID_BODY')
      const cnt = await pool.query(
        'select count(*)::int as n from aftersales.ticket where org = $1 and client_request_id = $2',
        [ORG, req],
      )
      expect(cnt.rows[0].n, `${JSON.stringify(patch)} 不得落库`).toBe(0)
    }
  })

  it('【回归 I-1·边界对照】合法边界仍被接受：damageQuantity 恰好 2147483647 ⇒ 201', async () => {
    const boundary = await submit(appGuest, { ...validBody('req-i1-max'), damageQuantity: 2147483647 })
    expect(boundary.status).toBe(201)
    // 反向：再大一个就 400（上界是【恰好 int4 上限】，不是更松也不是更紧）
    const over = await submit(appGuest, { ...validBody('req-i1-over'), damageQuantity: 2147483648 })
    expect(over.status).toBe(400)
  })

  // ── 终审修复轮 1（I-2）：7 处 path-param id 守卫收成 routes/context.ts 的 parseIdParam ──
  // 修前内联守卫是 `!Number.isInteger(id) || id <= 0`，而 `Number.isInteger(1e23) === true`
  // ⇒ 超大数字串放行 ⇒ 落进 bigint 参数位 ⇒ 500（实测 `GET …/tickets/1e23` ⇒ 500）；
  // `Number('1.0') === 1`、`Number('1e2') === 100` ⇒ 非规范 id 被【静默接受】。
  // 本用例是【访客面 + 管理面】两条真实路由的端到端连线证据（helper 本身的形状由
  // routes/context.test.ts 的单测钉住）。各处【保留原有的状态码】：管理面 400、访客面 404。
  it('【回归 I-2】路径 id 越界 / 非规范 ⇒ 不是 500，且各站点保留原有状态码', async () => {
    for (const raw of ['1e23', '99999999999999999999999', '1e30', '1.0', '1e2', '-1', 'abc', '0']) {
      const m = await appManage.request(`/tickets/${raw}`)
      expect(m.status, `管理端 GET /tickets/${raw}`).toBe(400)
      expect((await m.json()) as { error: string }, `管理端 /tickets/${raw}`).toMatchObject({
        error: 'INVALID_ID',
      })

      const g = await appGuest.request(`/guest/tickets/${raw}`)
      expect(g.status, `访客端 GET /guest/tickets/${raw}`).toBe(404)
      expect((await g.json()) as { error: string }, `访客端 /guest/tickets/${raw}`).toMatchObject({
        error: 'NOT_FOUND',
      })
    }
  })

  it('【回归 I-2·边界对照】规范 id 仍然放行：不存在的 id=999999999 ⇒ 各自原有语义', async () => {
    // 管理端：行不存在 ⇒ 404 NOT_FOUND（**不是** INVALID_ID——守卫放行了，是查询没命中）
    const m = await appManage.request('/tickets/999999999')
    expect(m.status).toBe(404)
    expect((await m.json()) as { error: string }).toMatchObject({ error: 'NOT_FOUND' })
    // 访客面同理（此前该用例已存在，这里补一条形状一致的对照）
    const g = await appGuest.request('/guest/tickets/999999999')
    expect(g.status).toBe(404)
  })

  // ── 账户统一 Task 10：guest 面读侧按【绑定集合】收窄 ──
  // 正式态会话带 boundExternalIds（SDK Identity §4.3，同一账户全部 active 绑定的 external_id）：
  // guest 读过滤从「submitter_openid = 登录 openid」放宽为「∈ 绑定集合」；写路径
  // （submitter_openid / uploader_openid 的落值）仍 = identity.userId——红线：只动读侧。
  const openidA = 'openid-mba'
  const openidB = 'openid-mbb'
  const guestA = makeIdentity({ orgId: ORG, userId: openidA, scopes: ['aftersales:guest'] })
  const guestB = makeIdentity({ orgId: ORG, userId: openidB, scopes: ['aftersales:guest'] })
  const appA = buildTestApp(mod, guestA, ctx, TENANT_CFG)
  const appB = buildTestApp(mod, guestB, ctx, TENANT_CFG)
  const appMulti = buildTestApp(
    mod,
    makeIdentity({ orgId: ORG, userId: openidA, boundExternalIds: [openidA, openidB], scopes: ['aftersales:guest'] }),
    ctx,
    TENANT_CFG,
  )

  it('【多绑】GET /guest/tickets：绑定集合内两个 openid 的单都可见（total 与 items 一致）', async () => {
    const a = await submit(appA, validBody('req-mb-list-a'))
    const b = await submit(appB, validBody('req-mb-list-b'))
    expect(a.status).toBe(201)
    expect(b.status).toBe(201)
    const idA = ((await a.json()) as { id: number }).id
    const idB = ((await b.json()) as { id: number }).id

    const res = await appMulti.request('/guest/tickets')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { total: number; items: { id: number }[] }
    const ids = body.items.map((t) => t.id)
    expect(ids).toContain(idA)
    expect(ids).toContain(idB)
    expect(body.total).toBeGreaterThanOrEqual(2)
  })

  it('同店（S01）放行、跨店（bob 在 S02）404：可见性按门店集合，不放宽成全租户', async () => {
    // alice 与 mba 同店 S01；bob 暂时移出到 S02
    await pool.query(
      `delete from aftersales.employee_store
        where org = $1 and employee_id = (select id from aftersales.employee where org = $1 and open_id = 'openid-bob')`, [ORG])
    await pool.query(
      `insert into aftersales.employee_store(org, employee_id, store_code)
       select $1, id, 'S02' from aftersales.employee where org = $1 and open_id = 'openid-bob'`, [ORG])

    const a = await submit(appGuest, validBody('req-cross-detail'))
    expect(a.status).toBe(201)
    const idA = ((await a.json()) as { id: number }).id

    // 同店（carol）放行
    const sameStore = await appGuestCarol.request(`/guest/tickets/${idA}`)
    expect(sameStore.status).toBe(200)

    // 跨店（bob 在 S02）⇒ 404，与「不存在」同形
    const foreign = await appGuestBob.request(`/guest/tickets/${idA}`)
    expect(foreign.status).toBe(404)
    expect(((await foreign.json()) as { error: string }).error).toBe('NOT_FOUND')

    // 复原 bob 到 S01
    await pool.query(
      `delete from aftersales.employee_store
        where org = $1 and employee_id = (select id from aftersales.employee where org = $1 and open_id = 'openid-bob')`, [ORG])
    await pool.query(
      `insert into aftersales.employee_store(org, employee_id, store_code)
       select $1, id, 'S01' from aftersales.employee where org = $1 and open_id = 'openid-bob'`, [ORG])
  })

  it('【多绑·红线】写路径不变：多绑身份提交 ⇒ submitter_openid 仍落 identity.userId（登录 openid）', async () => {
    const res = await submit(appMulti, validBody('req-mb-write'))
    expect(res.status).toBe(201)
    const id = ((await res.json()) as { id: number }).id
    const row = await pool.query<{ submitter_openid: string }>(
      'select submitter_openid from aftersales.ticket where org = $1 and id = $2',
      [ORG, id],
    )
    expect(row.rows[0].submitter_openid).toBe(openidA)
  })

  it('【多绑】认领校验按集合：集合内 openid（oB）上传的附件认领得到；集合外（bob）的仍抢不走', async () => {
    const REQ = 'req-mb-claim'
    // 「先传图后提交」的跨渠道时序：图是在 oB 渠道传的，工单在多绑会话（登录 oA）提交
    const theirs = await seedAttachment(REQ, openidB, 'm1')
    const foreign = await seedAttachment(REQ, 'openid-bob', 'm2')

    const res = await submit(appMulti, { ...validBody(REQ), attachmentIds: [theirs.id, foreign.id] })
    expect(res.status).toBe(201)
    const ticketId = ((await res.json()) as { id: number }).id

    // 集合内 ⇒ 认领（ticket_id 落上）；集合外 ⇒ C-1 多绑版：抢不走（ticket_id 保持 null）
    const rows = await pool.query<{ id: string; ticket_id: string | null }>(
      'select id, ticket_id from aftersales.ticket_attachment where org = $1 and id = any($2::bigint[]) order by id',
      [ORG, [theirs.id, foreign.id]],
    )
    const byId = new Map(rows.rows.map((r) => [Number(r.id), r.ticket_id]))
    expect(Number(byId.get(theirs.id))).toBe(ticketId)
    expect(byId.get(foreign.id)).toBeNull()
  })
})
