import { z } from 'zod'
import { TENANT_STORAGE } from '@platform/sdk'
import type { Identity } from '@platform/sdk'
import { storageCandidatesFor, storageResolverFor } from '../storage'
import { loadAttachments, normalizeTicketRow } from './ticket-manage'
// 分页常量与解析器在 routes/context.ts：与管理端【同一份】实现、【同一套】语义
// （此前本文件内联算 page/size 且无整数守卫 ⇒ 非法值 500；?size=-5 也与端点间漂移）。
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, guestIdentityIds, parseIdParam, parsePageParam , consoleBaseUrl} from './context'
import type { ModuleHono, RouteCtx } from './context'
import { myStoreCodes, resolveStoreAffiliation } from './affiliation'
import { RELATED_ORDER_SQL } from './ticket-query'
import { isValidDamageQuantity, MAX_DAMAGE_QUANTITY } from '../domain/ticket'
import { resolveBrand, resolveStoreLevel } from '../domain/brand'

/** ILIKE 的 `%` `_` 在用户输入里是通配符——转义掉，否则输入 `%` 等于匹配全部。
 *  与 `registration-guest.ts` / `masterdata.ts` 同款（三处各自定义是因为这几个文件互不 import）。 */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`)

const SubmitBody = z.object({
  // 客户端幂等键（spec §2.2）；同时是附件 object key 里的 {ticket_ref}（spec §2.3）
  clientRequestId: z.string().min(1).max(128),
  // 自然键（#500/#476/#3321）：门店 = data.dim_branch.code（canonical = `账套:源编码`，
  // 如 `64188:永仁01`）；商品 = data.dim_item.item_code（在售）。
  //
  // ⚠️ 字符集必须允许**中文**与 `:`：乐檬源门店编码是「凤庆01」「万科学府」这类中文串，发布键
  // 带账套前缀（#3321）后含 `:`。生产实测（2026-11-24）：旧 ASCII 白名单会让 97% 门店提单恒 400
  // （#2795）；此处放 Unicode 字母/数字 + `_` + `-` + `:`，**挡空格/点/控制字符**（无通配面），
  // 长度上限与发布契约对齐；存在性由后面的 dim_branch / dim_item 查询兜底（STORE_NOT_FOUND）。
  storeCode: z.string().regex(/^[\p{L}\p{N}_:-]{1,64}$/u),
  itemCode: z.string().regex(/^[\p{L}\p{N}_-]{1,64}$/u),
  // 挂原单取价（spec §6.2）：MO…/WO… 单号 + 单内商品行键。
  // 2026-12-17 起 MO 按批次拆行：单批行 line_key=grade；同单同商品跨多批时 line_key=grade-<批次md5前12位>；
  // WO=order_detail_num。行级三元组一起精确锁价——票面可追溯到具体那张 MO/WO 的那一批。
  orderNo: z.string().regex(/^(MO|WO)[0-9]{6,}$/),
  lineKey: z.string().regex(/^[0-9A-Za-z_-]{1,32}$/),
  // 2026-11-26（迁移 010）：列改成 numeric(12,2)，移动端已按两位小数收——服务端不再拒小数。
  // 上界沿用原 int4 业务口径（见 MAX_DAMAGE_QUANTITY），精度按列型最多两位。
  damageQuantity: z.number().nonnegative().max(MAX_DAMAGE_QUANTITY)
    .refine(isValidDamageQuantity, { message: 'damageQuantity 最多两位小数' }),
  // 到货时间（2026-11-25 对齐 wuji 源交互）：前端两个控件（日期+时间）拼 ISO 字符串。
  // 服务端只校验「能被 Date 解析」，不写死格式——时区由客户端给（带 Z 或 +08:00）。
  arrivalAt: z.string().datetime({ offset: true }).optional(),
  remark: z.string().max(2000).optional(),
  /** 本次提交要一起认领的附件（先传图后提交，见 spec §2.3） */
  attachmentIds: z.array(z.number().int().positive().safe()).max(50).optional(),
})

/**
 * 工单提交回执（#2805）：推给**提交人本人**（`user` = 提交时登录的 openid）。
 *
 * fail-open：通知是附加价值，绝不因为发不出去就回滚一张已经落库的工单——
 * 与审批通知同一纪律（见 registration-guest.ts 的同款 try/catch）。
 */
async function emitTicketSubmitted(
  ctx: RouteCtx,
  identity: Identity,
  p: { ticketCode: string; storeName: string; productName: string; damageQuantity: number },
): Promise<void> {
  if (!ctx.notify) return
  try {
    await ctx.notify.emit(identity, {
      eventKey: 'aftersales.ticket.submitted',
      eventId: `aftersales.ticket:${p.ticketCode}:submitted`,
      scope: p.ticketCode,
      payload: {
        user: identity.userId,
        ticketCode: p.ticketCode,
        storeName: p.storeName,
        productName: p.productName,
        damageQuantity: String(p.damageQuantity),
        // 模板 time4 的来源：提交时刻（本地时区，微信 time 类型建议 `YYYY-MM-DD HH:mm`）
        time: new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).slice(0, 16),
        link: `${consoleBaseUrl()}/app/aftersales`,
      },
    })
  } catch (e) {
    console.warn('[aftersales] ticket submitted notify failed（不阻断业务）:', e instanceof Error ? e.message : e)
  }
}

export function registerTicketGuest(r: ModuleHono, ctx: RouteCtx): void {
  // GET /guest/tickets —— 只回自己的（按绑定集合收窄：读侧 ∈ guestIdentityIds，spec §2.2 +
  // 账户统一设计 §4.1；写侧 submitter_openid 落值仍见 POST 处的 identity.userId）
  r.get('/guest/tickets', async (c) => {
    const identity = c.get('identity')
    // 与管理端同一口径（parsePageParam）：非法值回落默认值，超出上界夹住。
    const page = parsePageParam(c.req.query('page'), 1, Number.MAX_SAFE_INTEGER)
    const size = parsePageParam(c.req.query('size'), DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)

    // 可见性（2026-11-25 人裁改口径）：从「只看自己提交的」改为**看我有资格的门店下的全部工单**。
    // 未注册/未审批 ⇒ myStoreCodes 为空 ⇒ 空列表（不是全量）。
    const myStores = await myStoreCodes(ctx, identity.orgId, identity)
    if (myStores.length === 0) {
      return c.json({ items: [], total: 0, page, size })
    }
    // 多店员工切店：`?storeCode=` 只允许在其资格集合内（越界 = 403，不是静默空集）
    const wanted = c.req.query('storeCode')
    if (wanted !== undefined && !myStores.includes(wanted)) {
      return c.json({ error: 'STORE_NOT_AUTHORIZED' }, 403)
    }
    const scopeStores = wanted !== undefined ? [wanted] : myStores

    // 筛选（2026-11-26，对齐源「我的工单」的折叠筛选）：商品名模糊 + 日期范围。
    // 都用**参数追加**而不是拼字符串——这个 WHERE 已经有两段动态条件了，再拼就是注入面。
    const params: unknown[] = [identity.orgId, scopeStores]
    let where = 'org = $1 and store_code = any($2::text[])'
    const q = c.req.query('q')
    if (q) {
      params.push(`%${escapeLike(q)}%`)
      where += ` and product_name ilike $${params.length}`
    }
    const from = c.req.query('from')
    if (from) {
      params.push(from)
      where += ` and created_at >= $${params.length}::date`
    }
    const to = c.req.query('to')
    if (to) {
      // 含当天：`< to + 1 天`，不用 `<= to`（那会把当天 00:00 之后的全部漏掉）
      params.push(to)
      where += ` and created_at < ($${params.length}::date + interval '1 day')`
    }

    const totalRes = await ctx.pool.query<{ n: number }>(
      `select count(*)::int as n from aftersales.ticket where ${where}`,
      params,
    )
    const listRes = await ctx.pool.query(
      `select id, code, product_name, store_name, store_code, damage_quantity, status,
              amount_type, amount_minor, remark, ${RELATED_ORDER_SQL} as related_order,
              created_at, processed_at
         from aftersales.ticket
        where ${where}
        order by id desc
        limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, size, (page - 1) * size],
    )
    return c.json({
      items: listRes.rows.map(normalizeTicketRow),
      total: totalRes.rows[0].n,
      page,
      size,
    })
  })

  // GET /guest/tickets/:id —— 不是自己的 ⇒ 404（与不存在同形，不泄露"存在但不属于你"）；
  // 「自己的」= 绑定集合（同上，读侧 ∈ guestIdentityIds）
  r.get('/guest/tickets/:id', async (c) => {
    const identity = c.get('identity')
    const id = parseIdParam(c.req.param('id'))
    if (id === null) return c.json({ error: 'NOT_FOUND' }, 404)

    const res = await ctx.pool.query(
      // 2026-12-02：详情给门店侧展示「基本单位」（settlement_unit）与后台处理意见（opinion）。
      `select id, code, product_id, product_name, store_id, store_name,
              product_code, store_code,
              damage_quantity, status, amount_type, amount_minor, refund_ratio,
              settlement_source, settlement_order_no, settlement_item_code, settlement_line_key,
              settlement_price_minor, settlement_bizday, settlement_unit,
              opinion, remark, ${RELATED_ORDER_SQL} as related_order, created_at, processed_at
         from aftersales.ticket
        where org = $1 and id = $2 and store_code = any($3::text[])`,
      [identity.orgId, id, await myStoreCodes(ctx, identity.orgId, identity)],
    )
    const row = res.rows[0]
    if (!row) return c.json({ error: 'NOT_FOUND' }, 404)
    return c.json({
      ...normalizeTicketRow(row),
      // 与 ticket-manage 的详情端点同形：本请求候选集穿进加载器，逐行按 storage_ref 解析
      attachments: await loadAttachments(
        ctx, identity.orgId, id, storageResolverFor(storageCandidatesFor(c.get(TENANT_STORAGE))),
      ),
    })
  })

  // GET /guest/settlement-orders?storeCode=&days=&itemCode=&q=&all= —— 选单页数据源（#500 段③，spec §6.1）。
  // 默认：按店列近期结算单（bizday 倒序），days 默认 30、夹到 [1,90]。
  // 搜索（2026-12-28）：q 非空 → 忽略 days，在店内查**全历史**（单号前缀 / 商品编码前缀 / 商品名模糊），
  // 限最近 HISTORY_ORDER_LIMIT 张单（取完整行，不截断批次）；`all=1` 同理查全历史（供移动端选中
  // 搜索命中的历史商品后拉该商品全历史订单）；两者都空时行为与改造前逐字一致（近 30 天）。
  // 消费面 = data.dim_settlement_order_line 单表查询——售后不感知 MO/WO 两源（spec §0 通用性）。
  r.get('/guest/settlement-orders', async (c) => {
    const org = c.get('identity').orgId
    const storeCode = c.req.query('storeCode') ?? ''
    if (!storeCode) return c.json({ error: 'STORE_CODE_REQUIRED' }, 400)
    // `itemCode`（2026-11-25）：选了商品时才传——只回**含该商品**的行，
    // 前端按单分组后每单只呈现匹配行（对齐 wuji「一行一单品」的展示粒度）。
    const itemCode = c.req.query('itemCode') ?? ''
    const daysRaw = Number(c.req.query('days') ?? 30)
    const days = Number.isFinite(daysRaw) ? Math.min(Math.max(Math.trunc(daysRaw), 1), 90) : 30
    const q = (c.req.query('q') ?? '').trim()
    const all = c.req.query('all') === '1'
    const fullHistory = q !== '' || all

    const params: unknown[] = [org, storeCode]
    const conds = ['l.org = $1', 'l.store_code = $2']
    if (!fullHistory) {
      params.push(days)
      conds.push(`l.order_bizday >= current_date - $${params.length}::int`)
    }
    if (itemCode !== '') {
      params.push(itemCode)
      conds.push(`l.item_code = $${params.length}`)
    }
    if (q !== '') {
      if (/^(MO|WO)[0-9]*$/i.test(q)) {
        params.push(`${q.toUpperCase()}%`)
        conds.push(`l.order_no like $${params.length}`)
      } else {
        params.push(`${escapeLike(q)}%`)
        const codeIdx = params.length
        params.push(`%${escapeLike(q)}%`)
        const nameIdx = params.length
        conds.push(`(l.item_code ilike $${codeIdx} or l.item_name ilike $${nameIdx})`)
      }
    }

    const selectCols = `l.source, l.order_no, l.order_bizday::text as order_bizday, l.order_time,
              l.item_code, l.item_name, l.lot_no, l.line_key, l.quantity, l.price_minor, l.item_unit`
    const orderBy = 'l.order_bizday desc, l.order_no, l.item_code, l.lot_no, l.line_key'
    let sql: string
    if (fullHistory) {
      // 先挑最近 HISTORY_ORDER_LIMIT 张命中单，再取这些单的**完整行**——只截单数不截单内批次。
      const historyLimit = 50
      sql = `with matched as (
               select l.order_no
                 from data.dim_settlement_order_line l
                where ${conds.join(' and ')}
                group by l.order_no
                order by max(l.order_bizday) desc, l.order_no desc
                limit $${params.length + 1}
             )
             select ${selectCols}
               from data.dim_settlement_order_line l
               join matched m on m.order_no = l.order_no
              where ${conds.join(' and ')}
              order by ${orderBy}`
      params.push(historyLimit)
    } else {
      sql = `select ${selectCols}
               from data.dim_settlement_order_line l
              where ${conds.join(' and ')}
              order by ${orderBy}`
    }

    const res = await ctx.pool.query<{
      source: string; order_no: string; order_bizday: string; order_time: string | null
      item_code: string; item_name: string | null; lot_no: string | null; line_key: string
      quantity: string | null; price_minor: string; item_unit: string | null
    }>(
      // item_unit（2026-12-02）：提单页选行后展示「基本单位」，与处理弹窗冻结的单位同源。
      // lot_no（2026-12-17）：MO 按批次拆行后每行一个批次（空串=无批次）——移动端选单按批次挑。
      sql,
      params,
    )
    /** 按单分组：一单 = {orderNo, source, bizday, createTime, lines[]}——选单页的数据面（一行=一个批次）。 */
    const orders = new Map<string, {
      orderNo: string; source: string; bizday: string; createTime: string | null
      lines: {
        itemCode: string; itemName: string | null; lotNo: string; lineKey: string
        quantity: number | null; priceMinor: number; unitName: string | null
      }[]
    }>()
    for (const r of res.rows) {
      let o = orders.get(r.order_no)
      if (!o) {
        o = { orderNo: r.order_no, source: r.source, bizday: r.order_bizday, createTime: r.order_time, lines: [] }
        orders.set(r.order_no, o)
      }
      o.lines.push({
        itemCode: r.item_code,
        itemName: r.item_name,
        lotNo: r.lot_no ?? '',
        lineKey: r.line_key,
        quantity: r.quantity === null ? null : Number(r.quantity),
        priceMinor: Number(r.price_minor),
        unitName: r.item_unit,
      })
    }
    return c.json({ orders: [...orders.values()] })
  })

  // POST /guest/tickets —— 提交工单：单端点单事务（spec §0.3、§2.2）
  r.post('/guest/tickets', async (c) => {
    const identity = c.get('identity')
    const org = identity.orgId

    const parsed = SubmitBody.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) {
      // 2026-12-03：400 不落审计——把校验失败的字段路径打到日志，排障时能直接看出缺哪个键。
      console.warn('[aftersales] guest ticket INVALID_BODY', {
        issues: parsed.error.issues.map((i) => i.path.join('.')),
      })
      return c.json({ error: 'INVALID_BODY' }, 400)
    }
    const body = parsed.data

    // **归属执法**（2026-11-25 人裁，取代 ADR 2026-11-24 §3.1 的「不执法」）：
    // 只能提**自己有资格的门店**的单。未注册/待审批 ⇒ 空集 ⇒ 403。
    // 这条把「注册 → 审批」变成提单的前置条件——是需求要的语义，不是副作用。
    const myStores = await myStoreCodes(ctx, org, identity)
    if (!myStores.includes(body.storeCode)) {
      return c.json({ error: 'STORE_NOT_AUTHORIZED' }, 403)
    }

    // 归属一致性快照（ADR 2026-11-24 §7 P1-a）：执法后本列**恒为 matched**
    // （门店已在资格集合内）；保留是为了不改历史数据列与已发布的 admin 列。
    const storeAffiliation = await resolveStoreAffiliation(ctx, org, identity, body.storeCode)

    const client = await ctx.pool.connect()
    try {
      await client.query('begin')

      // ① 幂等：同 (org, clientRequestId) 已有 ⇒ 直接回既有工单，不新增行
      const dup = await client.query<{ id: string }>(
        'select id from aftersales.ticket where org = $1 and client_request_id = $2',
        [org, body.clientRequestId],
      )
      if (dup.rows[0]) {
        await client.query('commit')
        return c.json({ id: Number(dup.rows[0].id), duplicated: true }, 200)
      }

      // ② 引用校验（自然键，#476 同源）：门店 = 提报主体编码；商品 = dim_item.item_code（在售）。
      //    消费源 = 发布快照——不再是本地 product/store 副本（#500：那两份副本已断写）。
      //    #3313：门店读 `data.v_aftersales_store`（门店维 ∪ 登记过的外部客户）——独立账套的
      //    客户不是分支机构，但它就是这张单的报损主体，票面记它的登记名。
      const st = await client.query<{ code: string; name: string }>(
        'select code, name from data.v_aftersales_store where org = $1 and code = $2',
        [org, body.storeCode],
      )
      if (!st.rows[0]) {
        console.warn('[aftersales] guest ticket STORE_NOT_FOUND', { storeCode: body.storeCode })
        await client.query('rollback')
        return c.json({ error: 'STORE_NOT_FOUND' }, 400)
      }
      const store = st.rows[0]

      // 商品只校验「档案里存在」——**不排除停售**（2026-12-03）：
      // 售后针对的是**历史结算行**（挂原单取价），商品后来停售/淘汰不影响这笔历史交易。
      // 之前 `sale_cease = false` 会让停售商品的退款单恒 400 PRODUCT_NOT_FOUND
      // （生产 17% 商品为停售状态，退货/清仓场景必踩）。
      const it = await client.query<{ item_code: string; name: string }>(
        'select item_code, name from data.dim_item where org = $1 and item_code = $2',
        [org, body.itemCode],
      )
      if (!it.rows[0]) {
        console.warn('[aftersales] guest ticket PRODUCT_NOT_FOUND', { itemCode: body.itemCode })
        await client.query('rollback')
        return c.json({ error: 'PRODUCT_NOT_FOUND' }, 400)
      }
      const item = it.rows[0]

      // ③ 挂原单取价（spec §6.2）：按 (org, order_no, item_code, line_key) 精确取行冻结。
      //    行不存在 ⇒ PRICE_NOT_FOUND（fail-closed，不 fallback 档案价不取 0）；
      //    行在但 store_code ≠ 提交门店 ⇒ ORDER_STORE_MISMATCH（防串店引用别家的单）。
      //    六列随工单定死：后续调价/促销不得改写历史工单的金额依据（与 ② 的快照纪律同一原则）。
      const line = await client.query<{
        source: string; store_code: string; store_name: string | null; bizday: string
        price_minor: string; quantity: string | null; lot_no: string | null; item_unit: string | null
      }>(
        // quantity 是「基本数量」的来源（迁移 010 / issue #2884）：建单时冻结结算行的采购数量，
        // 让按比例退款的免赔门槛真正生效。它是 decimal(14,6)，pg 返回字符串。
        // lot_no / item_unit（2026-12-02）：结算行的批次号与单位，随单冻结，处理弹窗只读展示。
        `select source, store_code, store_name, order_bizday::text as bizday, price_minor, quantity,
                lot_no, item_unit
           from data.dim_settlement_order_line
          where org = $1 and order_no = $2 and item_code = $3 and line_key = $4`,
        [org, body.orderNo, body.itemCode, body.lineKey],
      )
      if (!line.rows[0]) {
        console.warn('[aftersales] guest ticket PRICE_NOT_FOUND', {
          storeCode: body.storeCode, orderNo: body.orderNo, itemCode: body.itemCode, lineKey: body.lineKey,
        })
        await client.query('rollback')
        return c.json({ error: 'PRICE_NOT_FOUND' }, 400)
      }
      const settlement = line.rows[0]
      if (settlement.store_code !== body.storeCode) {
        console.warn('[aftersales] guest ticket ORDER_STORE_MISMATCH', {
          storeCode: body.storeCode, orderStore: settlement.store_code, orderNo: body.orderNo,
        })
        await client.query('rollback')
        return c.json({ error: 'ORDER_STORE_MISMATCH' }, 400)
      }

      // 品牌/等级快照（#2892 / #2924）：品牌 product > store > 未分类；等级只取门店画像。
      // 解析失败 fail-open，只让这张单成为未分类/未分级，不阻断提单。快照后读侧不再 join。
      const brand = await resolveBrand(client, org, body.itemCode, body.storeCode)
      const level = await resolveStoreLevel(client, org, body.storeCode)

      const ins = await client.query<{ id: string }>(
        `insert into aftersales.ticket(
           org, client_request_id, submitter_openid,
           product_code, product_name, store_code, store_name,
           damage_quantity, basic_quantity, remark,
           settlement_source, settlement_order_no, settlement_item_code, settlement_line_key,
           settlement_price_minor, settlement_bizday, settlement_lot_no, settlement_unit,
           store_affiliation, arrival_at,
           brand_code, brand_name, brand_source, brand_origin,
           store_level_code, store_level_name, store_level_source)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
         returning id`,
        [
          org, body.clientRequestId, identity.userId,
          body.itemCode, item.name, body.storeCode, store.name,
          body.damageQuantity,
          // 结算行 quantity 可能为空（视图允许）——空值按 0 冻结，不编造数量；四元组仍可追溯。
          settlement.quantity ?? '0',
          body.remark ?? '',
          settlement.source, body.orderNo, body.itemCode, body.lineKey,
          Number(settlement.price_minor), settlement.bizday,
          // 批次号缺失落空串（读侧展示「—」）；单位可为 null。
          settlement.lot_no ?? '', settlement.item_unit ?? null,
          storeAffiliation, body.arrivalAt ?? null,
          brand.code, brand.name, brand.source, brand.origin,
          level.code, level.name, level.source,
        ],
      )
      const ticketId = Number(ins.rows[0].id)

      // ③ 编号：同一事务内补写（不是 generated column）——因为 M2b 迁移要【保留源编号】，
      //    生成列会让源编号落不进来。形状 AS-00000001，8 位补零。
      //    code 与 status 【从同一条 update 的 returning 读回】，不硬编码字面量：
      //    硬写 'pending' 会在将来状态默认值变化时对客户端静默说谎（协调者 T6 裁决 A）。
      const coded = await client.query<{ code: string; status: string }>(
        `update aftersales.ticket set code = 'AS-' || lpad(id::text, 8, '0') where org = $1 and id = $2 returning code, status`,
        [org, ticketId],
      )

      // ④ 认领附件：把本次幂等键下、**属于本上传者（绑定集合）**、尚未归属的附件挂到这张工单上。
      //
      // ⚠️ `and uploader_openid = any($5::text[])` 是【所有权谓词，不是可选项】。集合 =
      //    guestIdentityIds（账户统一设计 §4.1）：「本上传者」按多绑集合判——图在别的渠道
      //    （集合内另一 openid）传的，本会话照样认领；中间态/旧会话集合 = 登录 openid 单元素，
      //    行为与旧的 `= identity.userId` 逐字等价。
      //    少了它：同租户内任一访客只要把 clientRequestId 猜/撞成同一个值，就能认领【别人】尚未
      //    提交的附件，再经 GET /guest/tickets/:id 拿到该附件**完整的预签名 GET URL**
      //    （受害者侧 total=0，零可观测迹象）。终审已端到端实测（那条 UPDATE rowCount=1）。
      //    三个谓词合起来的语义 =「确实属于本次请求、且属于本上传者（的绑定集合）」——不必再额外查询。
      //    （写入值不在此处：submitter_openid 落 identity.userId，见上方 insert 的第三列。）
      if (body.attachmentIds?.length) {
        await client.query(
          `update aftersales.ticket_attachment
              set ticket_id = $3
            where org = $1 and id = any($4::bigint[])
              and client_request_id = $2 and ticket_id is null
              and uploader_openid = any($5::text[])`,
          [org, body.clientRequestId, ticketId, body.attachmentIds, guestIdentityIds(identity)],
        )
      }

      await client.query('commit')

      // 回执（#2805）：事务已提交后再发——通知失败不能拖累一张已经落库的工单
      await emitTicketSubmitted(ctx, identity, {
        ticketCode: coded.rows[0].code,
        storeName: store.name,
        productName: item.name,
        damageQuantity: body.damageQuantity,
      })

      return c.json(
        { id: ticketId, code: coded.rows[0].code, status: coded.rows[0].status, duplicated: false },
        201,
      )
    } catch (err) {
      await client.query('rollback').catch(() => {})
      // 并发下两个请求可能同时通过 ① 的存在性检查 ⇒ 唯一索引 (org, client_request_id) 让后到的那个
      // 报 23505。这不是错误，是幂等：回读既有工单返回（与 ① 同一语义）。
      if ((err as { code?: string }).code === '23505') {
        const again = await ctx.pool.query<{ id: string }>(
          'select id from aftersales.ticket where org = $1 and client_request_id = $2',
          [org, body.clientRequestId],
        )
        if (again.rows[0]) return c.json({ id: Number(again.rows[0].id), duplicated: true }, 200)
      }
      throw err
    } finally {
      client.release()
    }
  })
}
