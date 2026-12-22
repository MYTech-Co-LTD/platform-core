// routes/registration-guest.ts — 访客面：我的登记 / 提交登记变更 / 选商品（spec §2.5）。
//
// 身份：访客 session（identity.userId = openid、orgId = 租户），**不查 Casdoor**（§1.3——
// 移动端面向加盟商，是外部身份）。
//
// 「有限制」落在业务数据上：提交工单前必须有已审批的登记 —— 该判定在 M3b-2 的移动端消费
// `GET /guest/me/registration` 的结果；**本文件不替它决定 UI 怎么呈现**。
import { z } from 'zod'
import { RegistrationError, computeRegistration } from '../domain/registration'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, guestIdentityIds, parsePageParam , consoleBaseUrl} from './context'
import type { ModuleHono, RouteCtx } from './context'
import { myStoreCodes, readMySnapshot } from './affiliation'

/** 目标值：客户端只表达「我要变成什么」（spec §2.5 纪律②），差异由服务端算 */
const TargetBody = z.object({
  name: z.string().min(1).max(200),
  phone: z.string().max(50),
  // 门店引用 = `data.dim_branch.code` 自然键（#476；#3321 起 canonical = `账套:源编码`）。
  // 长度/字符集与 dim_branch.code 的发布契约对齐——这里只挡明显乱形；
  // 门店数不设上限（#3311），存在性由提交处理里的 `STORE_NOT_FOUND` 校验兜住。
  storeCodes: z.array(z.string().min(1).max(64)),
})

/**
 * 绑定身份视图（账户统一 Task 9，设计稿 §2「userApp 内展示当前绑定身份 + 异议入口」）。
 * `status` 只声明 active|disputed 两态：pending 是「申请在途」（hasPendingApproval 已表达）、
 * revoked 是管理员侧动作——两者对访客都没有可展示的绑定语义，路由侧一律收敛成 `null`，
 * 不把 SDK 视图的四态原样透出去。
 */
interface GuestIdentity {
  bound: boolean
  status: 'active' | 'disputed'
  boundVia: 'auto' | 'manual' | null
  /** 服务端掩码后的账户锚（identity_link.phone 掩码形）；前端不再自行掩码 */
  accountMasked: string
}

/** describeOwn 视图 → 访客可见的 identity 字段；无服务/无行/非两态 ⇒ null（不泄露绑定存在性） */
async function readGuestIdentity(ctx: RouteCtx, org: string, openid: string): Promise<GuestIdentity | null> {
  if (!ctx.identityLinks) return null
  const link = await ctx.identityLinks.describeOwn(org, openid)
  if (link === null || (link.status !== 'active' && link.status !== 'disputed')) return null
  return {
    bound: link.status === 'active',
    status: link.status,
    // boundVia 只对「在效的绑定」有意义：disputed 行收 null（「怎么绑的」已随绑定失效）
    boundVia: link.status === 'active' ? link.boundVia : null,
    accountMasked: link.phoneMasked ?? '',
  }
}

/** ILIKE 的 `%` `_` 在搜索词里是通配符——转义掉，否则用户输入 `%` 等于全表匹配（同 masterdata.ts） */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`)

export function registerRegistrationGuest(r: ModuleHono, ctx: RouteCtx): void {
  // ── 我的登记 ──────────────────────────────────────────────────────────────
  r.get('/guest/me/registration', async (c) => {
    const identity = c.get('identity')
    const org = identity.orgId
    const openids = guestIdentityIds(identity)
    const snap = await readMySnapshot(ctx, org, openids)
    // pending 检查同按集合：申请在别的渠道（中间态）提交的，这里也报「有 待审」——
    // 否则多绑用户会从另一渠道再提一份申请（部分唯一索引按 open_id 分桶，拦不住跨渠道重复）。
    const pending = await ctx.pool.query(
      `select 1 from aftersales.employee_approval where org = $1 and open_id = any($2::text[]) and status = 'pending'`,
      [org, openids],
    )
    return c.json({
      registration: snap ? { name: snap.name, phone: snap.phone, storeCodes: snap.storeCodes } : null,
      hasPendingApproval: pending.rowCount! > 0,
      // 账户统一 Task 9：identityLinks 缺省（旧宿主/单测）⇒ identity:null，与 matchOnApplication
      // 的容缺省口径同一条——不因可选能力缺位把整个响应打挂。
      identity: await readGuestIdentity(ctx, org, identity.userId),
    })
  })

  // ── 绑定身份异议（账户统一 Task 9；设计稿 §2 的「异议入口」）────────────────────────
  // 无 active 绑定（含服务缺省）⇒ 200 {disputed:false}，**不 404**——404/4xx 差异本身就是
  // 「你有没有绑定」的侧信道，这恰好是访客面最不该泄露的东西。真正的状态判定在宿主
  // identityLinks.dispute（与 describeOwn 同一挑选：active 优先、否则最新），本模块零 SQL。
  r.post('/guest/me/identity/dispute', async (c) => {
    const identity = c.get('identity')
    const disputed = ctx.identityLinks
      ? await ctx.identityLinks.dispute(identity.orgId, identity.userId)
      : false
    return c.json({ disputed })
  })

  // ── 提交登记/变更 ────────────────────────────────────────────────────────
  r.post('/guest/employee-approvals', async (c) => {
    const { orgId: org, userId: openid } = c.get('identity')
    const parsed = TargetBody.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'INVALID_BODY' }, 400)
    const target = parsed.data

    // 门店必须在**本租户**的提报主体里（#3311）：审批通过时是按 `new_info.storeCodes` **原样**
    // 落 `employee_store` 的（registration-manage 不再校验）⇒ 这里是挡「任意编码灌进门店链」
    // 的唯一一道闸。门店数上限取消后它更是必须的；与后台新建/编辑的 `firstStoreMissingInOrg`
    // 同口径：混进一家不存在的就整单拒绝（fail-closed），不静默丢。
    // 提报主体 = `data.v_aftersales_store`（门店维 ∪ 登记过的外部客户，#3313）——独立账套的
    // 客户不是分支机构，但它的员工就登记在这家「门店」上。
    const wanted = [...new Set(target.storeCodes)]
    if (wanted.length > 0) {
      const found = await ctx.pool.query<{ code: string }>(
        'select code from data.v_aftersales_store where org = $1 and code = any($2::text[])', [org, wanted])
      const have = new Set(found.rows.map((r) => r.code))
      if (wanted.some((c) => !have.has(c))) return c.json({ error: 'STORE_NOT_FOUND' }, 400)
    }

    // 读旧档案按绑定集合（同 GET 侧）；下面的写入 open_id 仍 = 登录 openid（红线：只动读侧）
    const snap = await readMySnapshot(ctx, org, guestIdentityIds(c.get('identity')))
    let diff: ReturnType<typeof computeRegistration>
    try {
      diff = computeRegistration(snap ? { name: snap.name, phone: snap.phone, storeCodes: snap.storeCodes } : null, target)
    } catch (e) {
      // 「您没有修改任何信息」——源侧同样是拒绝提交（不是静默成功）
      if (e instanceof RegistrationError) return c.json({ error: 'INVALID_BODY', message: e.message }, 400)
      throw e
    }

    let approvalId: number
    try {
      const ins = await ctx.pool.query<{ id: string }>(
        `insert into aftersales.employee_approval(org, open_id, approve_type, old_info, new_info)
         values ($1, $2, $3, $4::jsonb, $5::jsonb) returning id`,
        [org, openid, diff.approveType, JSON.stringify(diff.oldInfo), JSON.stringify(diff.newInfo)],
      )
      approvalId = Number(ins.rows[0]!.id)
    } catch (e) {
      // ★ 防重**由库保证**（spec §2.5 纪律①）：部分唯一索引在并发下也拦得住。
      //   不先查后插——那正是源侧前端判定的做法，两个并发请求都能查到 0 条 ⇒ 都插入。
      if ((e as { code?: string }).code === '23505') return c.json({ error: 'APPROVAL_PENDING' }, 409)
      throw e
    }

    // 账户统一（Task 7）：申请已落库、201 应答前触发自动匹配。identityLinks 缺省
    // （旧宿主/单测）⇒ 跳过照旧 201。匹配失败抛错 ⇒ 500 裸露（在 try 外，不会被 409 防重
    // 分支吞掉）——**不回滚申请**：申请是业务事实且 409 防重意味着重试进不来，绑定可由
    // 管理员从 pending 队列人工补绑。
    if (ctx.identityLinks) {
      await ctx.identityLinks.matchOnApplication({
        org,
        provider: 'wechat-oa',
        externalId: openid,
        phone: target.phone,
        approvalId,
      })
    }

    // 通知（fail-open）：审批人由 notify 层按 aftersales:manage 解析；失败不得阻塞业务。
    if (ctx.notify) {
      try {
        await ctx.notify.emit(c.get('identity'), {
          eventKey: 'aftersales.employee_approval.pending',
          eventId: `aftersales.employee_approval:${approvalId}:pending`,
          scope: String(approvalId),
          payload: {
            approvalId: String(approvalId),
            approveType: diff.approveType,
            applicantName: target.name,
            phone: target.phone,
            // thing 限 20 字：多店时取前三个 + 省略，避免超长被微信拒
            stores: target.storeCodes.length > 3
              ? `${target.storeCodes.slice(0, 3).join('、')}等${target.storeCodes.length}家`
              : target.storeCodes.join('、'),
            // 审批页是单页列表（无 :id 深链）；审批单号在 scope/payload 里
            link: `${consoleBaseUrl()}/console/aftersales/approvals`,
          },
        })
      } catch (e) {
        console.warn('[aftersales] notify emit failed（不阻断业务）:', e instanceof Error ? e.message : e)
      }
    }

    return c.json({ id: approvalId, approveType: diff.approveType }, 201)
  })

  // ── 选商品（M3b-2 的移动端要用）──────────────────────────────────────────
  // 与 `GET /products` 分面是**协议硬约束**：同一条 (method,path) 只能声明一次、一条声明只带
  // 一个 scope（spec §2.2 的同一条理由，与 /guest/tickets 同构）。
  r.get('/guest/products', async (c) => {
    const org = c.get('identity').orgId
    const q = c.req.query('q')
    const page = parsePageParam(c.req.query('page'), 1, Number.MAX_SAFE_INTEGER)
    const size = parsePageParam(c.req.query('size'), DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)

    const params: unknown[] = [org]
    let where = 'org = $1'
    if (q) {
      params.push(`%${escapeLike(q)}%`)
      // 名称或编码：改名后忘新名时仍可直接输 item_code（与 /guest/settlement-products 同口径）
      where += ` and (name ilike $${params.length} or item_code ilike $${params.length})`
    }
    const totalRes = await ctx.pool.query<{ n: number }>(
      `select count(*)::int as n from data.dim_item where ${where}`,
      params,
    )
    const listRes = await ctx.pool.query(
      `select item_code, bar_code, name, spec, unit_name, sale_cease, eliminate from data.dim_item
        where ${where} order by item_code limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, size, (page - 1) * size],
    )
    return c.json({
      items: listRes.rows.map((p) => ({
        code: String(p.item_code),
        barCode: p.bar_code === null ? null : String(p.bar_code),
        name: p.name,
        spec: p.spec,
        unitName: p.unit_name,
        saleCease: p.sale_cease,
        eliminate: p.eliminate,
      })),
      total: totalRes.rows[0]!.n,
      page,
      size,
    })
  })

  // ── 选商品（按门店 / 全门店历史订单）────────────────────────────────────
  // 商品名称会变，但结算行仍保留历史 item_name + item_code。商品搜索
  // = 当前档案 ∪ 结算行近 N 天的名称/编码，按 item_code 去重；最终仍回填 code。
  //   · 带 storeCode：只搜该店（必须在本人可见门店内，越权 403）；
  //   · 不带 storeCode：在「本人可见门店集合」内搜（不是全租户——与订单列表同一授权面）。
  // 时间窗必须与 /guest/settlement-orders 一致（默认 30 天），否则会出现
  // 「搜到历史名 → 选中 → 订单列表为空」的错位。
  //
  // 查询形状：历史名/别名在 agg CTE 里一次聚合后 left join，**不用相关子查询**。
  // 相关子查询把 plan cost 抬到 100 万量级 ⇒ 每次执行触发 JIT 编译（生产实测多 ~400 ms），
  // 索引省下的时间全被吃掉；join 版 cost 回到 ~100，JIT 不触发（实测 53 ms vs 459 ms）。
  r.get('/guest/settlement-products', async (c) => {
    const identity = c.get('identity')
    const org = identity.orgId
    const storeCode = (c.req.query('storeCode') ?? '').trim()
    const q = (c.req.query('q') ?? '').trim()
    if (!q) return c.json({ error: 'QUERY_REQUIRED' }, 400)

    // 与提单/订单列表同一归属执法：只能搜自己有资格的门店。
    const myStores = await myStoreCodes(ctx, org, identity)
    if (storeCode && !myStores.includes(storeCode)) {
      return c.json({ error: 'STORE_NOT_AUTHORIZED' }, 403)
    }

    const daysRaw = Number(c.req.query('days') ?? 30)
    const days = Number.isFinite(daysRaw) ? Math.min(Math.max(Math.trunc(daysRaw), 1), 90) : 30
    const like = `%${escapeLike(q)}%`
    // 未指定门店时的搜索面 = 本人可见门店集合（空集合 ⇒ 只有档案命中，不回全租户历史）
    const storeScope: string | string[] = storeCode || myStores

    const res = await ctx.pool.query(
      `with hist as (
         select item_code, item_name, max(order_bizday) as last_day
           from data.dim_settlement_order_line
          where org = $1
            and ${storeCode ? 'store_code = $2' : 'store_code = any($2::text[])'}
            and order_bizday >= current_date - $3::int
            and item_name is not null and item_name <> ''
          group by item_code, item_name
       ),
       agg as (
         select item_code,
                (array_agg(item_name order by last_day desc))[1] as hist_name,
                array_agg(distinct item_name) as aliases
           from hist
          group by item_code
       ),
       hist_hits as (
         select item_code
           from agg
          where hist_name ilike $4 or item_code ilike $4
       ),
       arch as (
         select item_code, bar_code, name, spec, unit_name, sale_cease, eliminate
           from data.dim_item
          where org = $1 and (name ilike $4 or item_code ilike $4)
       ),
       codes as (
         select item_code from arch
         union
         select item_code from hist_hits
       )
       select c.item_code,
              a.bar_code, a.spec, a.unit_name, a.sale_cease, a.eliminate,
              coalesce(a.name, g.hist_name) as name,
              coalesce(g.aliases, '{}'::text[]) as aliases
         from codes c
         left join arch a on a.item_code = c.item_code
         left join agg g on g.item_code = c.item_code
        order by name, c.item_code
        limit 100`,
      [org, storeScope, days, like],
    )
    const items = res.rows.map((p) => ({
      code: String(p.item_code),
      barCode: p.bar_code === null || p.bar_code === undefined ? null : String(p.bar_code),
      name: String(p.name ?? ''),
      spec: p.spec ?? null,
      unitName: p.unit_name ?? null,
      saleCease: p.sale_cease ?? null,
      eliminate: p.eliminate ?? null,
      aliases: Array.isArray(p.aliases)
        ? (p.aliases as unknown[]).filter((x): x is string => typeof x === 'string' && x !== '')
        : [],
    }))
    // 搜索面只取前 100 个候选；`total` 即本次返回数，避免移动端继续翻页（搜索词应收窄）。
    // ⚠️ 全门店搜索命中面更大：这里是「按名称排序后截断」，搜到 100 名以后的历史名不会出现——
    // 前端应引导用更具体的词，而不是把 100 当成完整结果。
    return c.json({ items, total: items.length, page: 1, size: items.length })
  })

  // ── 选门店（M3b-2 的移动端要用；spec §3.2）──────────────────────────────
  // 与 `GET /stores` 分面是**协议硬约束**：同一条 (method,path) 只能声明一次、一条声明只带
  // 一个 scope（spec §2.2 的同一条理由，与 /guest/products 同构）。
  //
  // 两个调用方（实读源侧）：登记页按**名称**搜（`q`）；提交页按**我的登记 code** 取明细（`codes`）。
  // `codes` 不是可有可无——提交页的口径是「选我登记的门店」，code 来自 /guest/me/registration，
  // 而**名字**只能从这里取。
  r.get('/guest/stores', async (c) => {
    const org = c.get('identity').orgId
    const q = c.req.query('q')
    const codesRaw = c.req.query('codes')
    const page = parsePageParam(c.req.query('page'), 1, Number.MAX_SAFE_INTEGER)
    const size = parsePageParam(c.req.query('size'), DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)

    const exact = c.req.query('exact') === '1'
    const params: unknown[] = [org]
    let where = 'org = $1'
    if (q) {
      if (exact) {
        // 精确等值 + **品牌前缀归一变体**（2026-11-24 保密口径 #2762）：
        // 同一实体店在 wuji（员工记忆）与乐檬维表（平台数据）里叫法不同——
        // 「品品甜临沧凤庆1店」 vs 「临沧凤庆1店」。把「原文 / 去品牌前缀」都作为等值候选，
        // 员工两种输法都能命中；而部分关键词（「凤庆」「品品甜」）依然搜不出 ⇒ 枚举防住。
        const variants = [q, q.replace(/^(品品甜|熊喵)/, '')].filter((v) => v !== '')
        params.push(variants)
        // 同时匹配源侧裸编码 branch_code（#3321）：用户常直接输入「永仁01」，两账套撞码时两行都回。
        where += ` and (name = any($${params.length}::text[]) or code = any($${params.length}::text[]) or branch_code = any($${params.length}::text[]))`
      } else {
        params.push(`%${escapeLike(q)}%`)
        where += ` and (name ilike $${params.length} or code ilike $${params.length} or branch_code ilike $${params.length})`
      }
    }
    // 保密口径（#2772 / 2026-11-24 ADR）：访客侧**只许按关键词或已登记 code 取门店**，
    // 禁止全量预载——「无参数 ⇒ 回全量」等于给任何人一个门店清单接口（枚举竞对门店网络）。
    // 前端从不无参调用；这里 fail-closed 是对**直接打 API** 的兜底。
    if (!q && codesRaw === undefined) {
      return c.json({ error: 'STORE_QUERY_REQUIRED' }, 400)
    }
    if (codesRaw !== undefined) {
      // 约定：空串 = **空集**（调用方说「我没有任何门店」），不是「不过滤」——
      // 不过滤会把全量门店回给访客，是这批端点里最不该发生的一种静默降级。
      const parts = codesRaw === '' ? [] : codesRaw.split(',')
      // 只认 dim_branch.code 的发布契约形状（非空、限长、无通配/注入面字符）：坏值一律 400，
      // **不静默丢弃**——少几个门店比报错难查得多。
      // ⚠️ 字符集必须允许中文与 `:`：乐檬源编码含中文，canonical 键带账套前缀（#3321）。
      // 旧的 `[A-Za-z0-9_-]` 白名单会让这些 code 直接 400（#2795 同一根因）。
      const codes = parts.map((t) => (/^[\p{L}\p{N}_:-]{1,64}$/u.test(t) ? t : null))
      if (codes.some((v) => v === null)) {
        return c.json({ error: 'INVALID_CODES' }, 400)
      }
      if (codes.length === 0) return c.json({ items: [], total: 0, page, size })
      params.push(codes)
      where += ` and code = any($${params.length}::text[])`
    }

    // #476：数据源 = 发布快照。与 /guest/products 同构：回 total ⇒ 可真分页。
    // #3313：读 `data.v_aftersales_store`（门店维 ∪ 登记过的外部客户）——独立账套的客户
    // 按登记名精确搜索也能命中，它的员工才登记得了。保密口径不变（仍只许按名/编码取）。
    const totalRes = await ctx.pool.query<{ n: number }>(
      `select count(*)::int as n from data.v_aftersales_store where ${where}`,
      params,
    )
    const listRes = await ctx.pool.query(
      `select code, name, enable, address, phone from data.v_aftersales_store
        where ${where} order by code limit $${params.length + 1} offset $${params.length + 2}`,
      [...params, size, (page - 1) * size],
    )
    return c.json({
      items: listRes.rows.map((s) => ({
        code: String(s.code),
        name: s.name,
        enable: s.enable,
        address: s.address,
        phone: s.phone,
      })),
      total: totalRes.rows[0]!.n,
      page,
      size,
    })
  })
}
