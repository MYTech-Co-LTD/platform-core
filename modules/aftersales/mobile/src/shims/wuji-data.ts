// src/shims/wuji-data.ts —— `@wujibase/wuji-data` 的收窄替身（spec §3.2 三 shim 表）：
// **6 个表对象**，每个只实现保留页真正调到的方法，映射到具体域端点
// （`identity_link` 是账户统一 Task 9 的域侧新增，源侧没有这张表）。
//
// 收窄的边界（写在这里免得后来者以为漏了）：
//   · `wechat_openid` —— 前端微信 OAuth 的 token 缓存，已由 M1 宿主路取代 ⇒ 不提供；
//   · `users` / `outbound_detail` —— 只出现在被裁掉的 loadUserStores / loadOrders 里 ⇒ 不提供；
//   · `after_sales_work_order.count` —— 源侧拿它按前缀数单生成工单号，而域侧工单号由服务端
//     生成（`AS-00000001`，spec §2.2 ③）⇒ 不提供，`generateOrderNumber` 一并删除。
import { ApiError, apiGet, apiSend } from './http'
import { currentClientRequestId } from './client-request-id'

// ── 源侧行形状：camelCase 的域响应 → snake_case 的源侧字段，页面/组件因此一行不改 ──
export interface StoreRow {
  /** #476：dim_branch.code 自然键（字符串）——不再是本地数字 id */
  id: string
  store_name: string
  store_number: string
  is_enabled: string
}
export interface EmployeeRow {
  id: number
  employee_name: string
  employee_phonenumber: string
  /** 逗号分隔的门店 id（源侧形态；平台侧已规范化成 employee_store 关联表，spec §2.5） */
  store_info: string
  status: string
  _ctime: string
  _mtime: string
}
export interface ApprovalRow {
  id: number
  openid: string
  status: string
}
export interface ProductRow {
  /** #476：维表消费源切 `data.dim_item` 发布快照 ⇒ 自然键 code 字符串（不再是本地数字 id） */
  id: string
  product_name: string
  /** 同一 item_code 的历史名称（结算单里出现过的旧名；商品改名后仍可搜到） */
  aliases?: string[]
  /** ⚠️ 乐檬商品维**没有**无忌的「基本数量/基本单位价」（#476 口径②A：先不显示价格）——
   *  填 0 是「无价可依」的诚实值：工单金额依据的来源等价格数据接通后另切（issue #476）。 */
  basic_quantity: number
  basic_unit_price_minor: number
}

// 与模块根 api-types.ts 的 StoreItem/ProductItem **形状对齐**（#476：id → code 自然键、
// 价格/数量字段退役）。刻意不跨包 import——mobile 的构建隔离是「整包搬」纪律的一部分。
interface StoreItem { code: string; name: string; enable: boolean | null; address: string | null; phone: string | null }
interface ProductItem { code: string; barCode: string | null; name: string; spec: string | null; unitName: string | null; saleCease: boolean | null; eliminate: boolean | null; aliases?: string[] }
interface MyRegistration {
  registration: { name: string; phone: string; storeCodes: string[] } | null
  hasPendingApproval: boolean
  /** 账户统一 Task 9：绑定身份视图（形状 = 路由侧 GuestIdentity，刻意不跨包 import——mobile 构建隔离） */
  identity: GuestIdentity | null
}

/** 绑定身份视图（账户统一 Task 9）：`status` 只有两态——pending/revoked 在服务端就收敛成了
 *  null；`accountMasked` 是**服务端掩码**（同 console 侧 phoneMasked 的纪律：前端不再自行掩码）。 */
export interface GuestIdentity {
  bound: boolean
  status: 'active' | 'disputed'
  boundVia: 'auto' | 'manual' | null
  accountMasked: string
}

/** 域侧分页上界（`routes/context.ts` 的 `MAX_PAGE_SIZE`）——写在这里是这个数字的第二份来源，
 *  故旁边写明它的出处；改动后端上界时要一起改（Task 9 的收口清单里有这一条）。 */
const SERVER_MAX_PAGE_SIZE = 100
const MAX_PRODUCT_PAGES = 50

/**
 * 按编码批量取门店时**每批的编码数**（#3311）= 服务端单页上界：每批显式带 `size=100`，一批刚好全回。
 *
 * 为什么要分批：服务端 `GET /guest/stores?codes=…` 默认每页 **20** 条——一次请求、不带 size 时，
 * 挂了 20 家以上门店的员工在手机上**只能选到前 20 家**（2026-12-18 生产实测：约 200 个编码的
 * 请求 URL 4,965 字节、响应只有 1,067 字节 ≈ 20 家）。员工门店数上限取消后这条必须成立。
 * 分批顺带给 URL 长度封了顶：中文编码 URL 编码后每家约 46 字节，100 家 ≈ 4.6KB，
 * 远低于 Node 默认 16KB 的请求头上限（全租户 375 家一次发会撞 431）。
 */
const STORE_CODES_PER_REQUEST = SERVER_MAX_PAGE_SIZE

/** 域侧行 → 源侧 snake_case 行（`store_info.query` 的统一出口形状）。 */
function toStoreRow(s: StoreItem): StoreRow {
  return {
    // #476：`StoreItem.code` = `data.dim_branch.code` 自然键（= 源侧门店编号语义）——
    // 旧实现「编号退化成 id 字符串」的那条**已知落差**随发布快照接入自然修复。
    id: s.code,
    store_name: s.name,
    store_number: s.code,
    is_enabled: s.enable === false ? '0' : '1',
  }
}

/**
 * 认 `store_info.query` 的**两种已知 filter 形状**，认不出就**抛**。
 *
 * 为什么抛而不是回落：静默回落成「不过滤」= 把**全量门店**回给访客（本仓反复批的静默降级）。
 * 调用点只有两个、都有测试，抛出去的是一条开发期就能撞见的错。
 */
function parseStoreFilter(filter: unknown): { kind: 'ids'; ids: string[] } | { kind: 'search'; text: string } {
  const or = (filter as { OR?: unknown } | null)?.OR
  if (Array.isArray(or)) {
    // 空 OR 数组 = **空 id 集**（真实调用点 `OR: storeIds.map(...)` 在集合为空时的形态）。
    // 显式走 `ids=`（服务端按空集处理），**不是**回落成「不带参数的不过滤」。
    if (or.length === 0) return { kind: 'ids', ids: [] }
    const ids: string[] = []
    let sawId = false
    let sawName = false
    let text = ''
    for (const cond of or) {
      const c = cond as { id__eq?: unknown; store_name__eq?: unknown } | null
      // 判据是**键存在**（不是 `!== undefined`）：`{id__eq: undefined}` 也是「给了一个 id 位」，
      // 但它不是有限数 ⇒ 下面抛，绝不当成「没给 id」而回落到名字搜索/全量。
      if (c && 'id__eq' in c) {
        sawId = true
        if (typeof c.id__eq !== 'string' || c.id__eq === '') {
          throw new Error(`store_info.query: OR 里的 id__eq 不是非空字符串（#476 起为 dim_branch.code 自然键）：${JSON.stringify(c.id__eq)}`)
        }
        ids.push(c.id__eq)
      }
      if (typeof c?.store_name__eq === 'string') {
        sawName = true
        if (c.store_name__eq !== '') text = c.store_name__eq
      }
    }
    if (sawId) return { kind: 'ids', ids }
    if (sawName) {
      // 空搜索词**显式抛**，与「认不出的 filter」同一口径：不猜、不静默降级。
      // 放它过去的后果很具体——调用处（`store_info.query`）对 `text === ''` 既不设 `ids`
      // 也不设 `q`，请求于是退化成**不带任何收窄条件的全量门店**（本文件头注把这条列为
      // 「最不该发生的静默降级」）。当前两个调用点都先判了非空 ⇒ 打不到，但那是**调用点的
      // 自律，不是这里的保证**；空串在这里本来就意味着「没有可用的收窄条件」。
      if (text === '') {
        throw new Error('store_info.query: OR 里的 store_name__eq 是空串（空搜索词会退化成不过滤 = 全量门店）')
      }
      return { kind: 'search', text }
    }
  }
  throw new Error(
    `store_info.query: 认不出的 filter（本 shim 只支持 id__eq / store_name__eq 两种形状）：${JSON.stringify(filter)}`,
  )
}

export const store_info = {
  async query(args: { filter?: unknown; sort?: string; pageSize?: number } = {}): Promise<StoreRow[]> {
    const f = parseStoreFilter(args.filter)
    if (f.kind === 'ids') {
      // ⚠️ 参数名是 `codes`（服务端 `registration-guest.ts` 收的名字）。曾误写成 `ids`：
      // 服务端不认识它 ⇒ **静默回全量门店**（2026-11-24 真机实测，等于把门店清单开了个口子）。
      if (f.ids.length === 0) {
        // 空集显式写成 `codes=`（服务端按空集处理），**不是**省略参数——省略等于「不过滤」。
        const body = await apiGet<{ items: StoreItem[] }>('/guest/stores?codes=')
        return body.items.map(toStoreRow)
      }
      // 按编码取 = 闭集批量取回（调用方已经知道这些编码）：分批 + 每批 `size=100`，
      // 全部拿齐、不截断（见 `STORE_CODES_PER_REQUEST`）。调用方给的 `pageSize` 在这条路上
      // **不生效**——它的语义是「分页」，而这里要的是「全量」。
      const batches: string[][] = []
      for (let i = 0; i < f.ids.length; i += STORE_CODES_PER_REQUEST) {
        batches.push(f.ids.slice(i, i + STORE_CODES_PER_REQUEST))
      }
      const pages = await Promise.all(batches.map(async (batch) => {
        const qs = new URLSearchParams({ codes: batch.join(','), size: String(SERVER_MAX_PAGE_SIZE) })
        return (await apiGet<{ items: StoreItem[] }>(`/guest/stores?${qs}`)).items
      }))
      return pages.flat().map(toStoreRow)
    }
    // 登记页按名字搜（见 parseStoreFilter 的 search 分支）。
    const params = new URLSearchParams()
    // 源侧 `store_name__eq`/`store_number__eq` 语义 = **精确等值**（__eq 后缀）——
    // 翻译必须带 exact=1 恢复该语义（#2762：此前误译成 ilike 模糊，既改变源语义，
    // 又给访客开了「品牌词枚举门店」的泄露面）。服务端 exact=1 时按等值比对。
    params.set('q', f.text)
    params.set('exact', '1')
    if (args.pageSize) params.set('size', String(Math.min(args.pageSize, SERVER_MAX_PAGE_SIZE)))
    const qs = params.toString()
    const body = await apiGet<{ items: StoreItem[] }>(`/guest/stores${qs ? `?${qs}` : ''}`)
    return body.items.map(toStoreRow)
  },
}

export const employee_info = {
  /**
   * 源侧一律 `{filter: {openId__eq}}` ⇒ `GET /guest/me/registration`。
   * **filter 里的 openid 被忽略**：访客身份由 session（HttpOnly cookie）给，前端传什么都不改变
   * 服务端收窄的口径——这正是「身份只有一份来源」的落地（spec §3.2 摘 OAuth 块的同一条理由）。
   */
  async query(_args: { filter?: unknown; pageSize?: number } = {}): Promise<EmployeeRow[]> {
    const body = await apiGet<MyRegistration>('/guest/me/registration')
    if (body.registration === null) return []
    return [
      {
        id: 0,
        employee_name: body.registration.name,
        employee_phonenumber: body.registration.phone,
        store_info: body.registration.storeCodes.join(','),
        // 能读到快照 ⇒ 档案已是 approved（服务端只回 approved 的）。状态词表按源侧
        // `employee_info` 那一套（中文；spec §5 #9 记的三套并存），展示层保持原样。
        status: '通过',
        _ctime: '',
        _mtime: '',
      },
    ]
  },
}

export const employee_info_approve = {
  /**
   * 源侧 `{filter: {openid__eq, status__eq: '待审批'}}` ⇒ 读 `hasPendingApproval`。
   * ⚠️ 源侧这里是小写 `openid__eq`（`employee_info` 那边是 `openId__eq`）——**源里就不一致**，
   * 本 shim 不纠：纠了反而与源侧调用点对不上，而它本来就只用来判「有没有」。
   */
  async query(_args: { filter?: unknown } = {}): Promise<ApprovalRow[]> {
    const body = await apiGet<MyRegistration>('/guest/me/registration')
    return body.hasPendingApproval ? [{ id: 0, openid: '', status: '待审批' }] : []
  },

  /**
   * 域端点收的是**目标值** `{name, phone, storeCodes}`（spec §2.5 纪律②：差异由服务端算）。
   * `storeCodes` = `data.dim_branch.code` 自然键（#476），**字符串数组原样透传**——
   * 禁止 Number 化：dim code 是「凤庆01」这类字母数字混合串（2026-11-24 真机事故，
   * Number 化全变 NaN ⇒ 空数组 ⇒ 端点 INVALID_BODY）。字段名也对齐端点 TargetBody
   * （曾错写成 storeIds ⇒ zod strip 后缺 storeCodes 必 400）。
   * 源侧 payload 里的 `approvetype` / `openid` / `status` / `old_info` **一律不发**——
   * `old_info` 尤其不能发：服务端本来就知道当前行，发过去只会变成第二份事实。
   */
  // ⚠️ `approvetype` 收进类型但**不消费**：源侧调用点（与计划自己的用例）都传它，
  //    不收就是 TS2353（实测）。shim 的目标值映射本来就只读 `approveinfo`，
  //    差异由服务端算 ⇒ 收下它只是把**类型对齐调用点**，不改行为。
  async create(data: { approvetype?: string; approveinfo?: unknown } = {}): Promise<unknown> {
    const info = (data.approveinfo ?? {}) as {
      employee_name?: unknown
      employee_phonenumber?: unknown
      store_info?: unknown
    }
    const raw = info.store_info
    const storeCodes = (Array.isArray(raw) ? raw : String(raw ?? '').split(','))
      .map((x) => String(x).trim())
      .filter((x) => x !== '')
    try {
      return await apiSend('/guest/employee-approvals', 'POST', {
        name: String(info.employee_name ?? ''),
        phone: String(info.employee_phonenumber ?? ''),
        storeCodes,
      })
    } catch (e) {
      // 「已有待审批」在**服务端**是 409 APPROVAL_PENDING（部分唯一索引兜底，spec §2.5 纪律①）。
      // 源侧靠提交前查一次提示——那个判定并发下会漏，所以服务端的才算数；这里翻成源侧那句
      // 文案，页面的 catch 分支因此不用改。
      if (e instanceof ApiError && e.code === 'APPROVAL_PENDING') {
        throw new Error('您已有待审批的申请，请等待审批')
      }
      // 「您没有修改任何信息」由服务端 400 带 message 回（computeRegistration 抛的）——
      // 原样透出，与源侧那句提示一致。
      if (e instanceof ApiError && e.message !== '') throw new Error(e.message)
      throw e
    }
  },
}

export const identity_link = {
  /**
   * 当前绑定身份（账户统一 Task 9，设计稿 §2「userApp 内展示当前绑定身份 + 异议入口」）。
   * 源侧没有这张表——纯域侧能力，无源侧行为可移植。挂在 `/guest/me/registration` 的
   * identity 字段上（与登记档案同一响应），调用方无须为此多发第二种请求。
   */
  async query(): Promise<GuestIdentity | null> {
    const body = await apiGet<MyRegistration>('/guest/me/registration')
    return body.identity
  },

  /**
   * 提交身份异议（「这不是我」）：`POST /guest/me/identity/dispute` → `{disputed}`。
   * 无绑定/服务缺省都是 200 + false——「不向外泄露绑定存在性」是服务端契约，shim 原样透传。
   */
  async dispute(): Promise<boolean> {
    const body = await apiSend<{ disputed: boolean }>('/guest/me/identity/dispute', 'POST', {})
    return body.disputed
  },
}

export const product_archive = {
  /**
   * 源侧要「一次拿完」（`pageSize: 1000`），而域侧 `/guest/products` 的 `size` 上界是 100
   * ⇒ 这里**按页循环收齐**。上界 `MAX_PRODUCT_PAGES` 是防御：服务端 total 若因并发变动
   * 让我们永远收不齐，也不能把移动端拖进死循环。
   */
  async query(args: { filter?: unknown; sort?: string; pageSize?: number; singlePage?: boolean; storeCode?: string } = {}): Promise<ProductRow[]> {
    const f = (args.filter ?? {}) as { product_name__contains?: unknown }
    const q = typeof f.product_name__contains === 'string' ? f.product_name__contains : ''
    const storeCode = typeof args.storeCode === 'string' ? args.storeCode : ''

    // 有搜索词：当前档案 ∪ 结算行历史名称/编码（2026-12-28 起历史侧查**全历史**，不再限 30 天；
    // 与选单接口的 q/all 全历史对齐）。
    //   · 带门店 ⇒ 只搜该店；
    //   · 不带门店 ⇒ 服务端在「我登记的门店」范围内搜（不是全租户）。
    // 无搜索词的首屏预加载仍走档案分页（/guest/products），用户体感不变。
    if (q !== '') {
      const params = new URLSearchParams({ q })
      if (storeCode !== '') params.set('storeCode', storeCode)
      const body = await apiGet<{ items: ProductItem[] }>(`/guest/settlement-products?${params}`)
      return body.items.map((p) => ({
        id: p.code,
        product_name: p.name,
        aliases: p.aliases ?? [],
        basic_quantity: 0,
        basic_unit_price_minor: 0,
      }))
    }

    const size = Math.min(args.pageSize ?? SERVER_MAX_PAGE_SIZE, SERVER_MAX_PAGE_SIZE)
    // `singlePage`（2026-11-25）：商品选择器的**首屏候选**只要一页（源侧 pageSize:1000 一次拿，
    // 域侧上界 100 ⇒ 取第一页即可）。全量循环收齐会拉几千条，移动端首屏没必要等。
    const maxPages = args.singlePage ? 1 : MAX_PRODUCT_PAGES

    const out: ProductRow[] = []
    for (let page = 1; page <= maxPages; page++) {
      const params = new URLSearchParams({ page: String(page), size: String(size) })
      if (q !== '') params.set('q', q)
      const body = await apiGet<{ items: ProductItem[]; total: number }>(`/guest/products?${params}`)
      out.push(...body.items.map((p) => ({
        id: p.code,
        product_name: p.name,
        aliases: p.aliases ?? [],
        basic_quantity: 0,
        basic_unit_price_minor: 0,
      })))
      if (out.length >= body.total || body.items.length === 0) break
    }
    return out
  },
}

/** 字典项（移动端只读形状） */
export interface DictEntry {
  code: string
  label: string
}

/** 选项字典（2026-12-10）：提单页的报损原因快捷标签来自租户字典；只读启用项。 */
export const dictionary = {
  async query(keys: string[]): Promise<Record<string, DictEntry[]>> {
    const qs = new URLSearchParams({ keys: keys.join(',') })
    const body = await apiGet<{ dictionaries: Record<string, DictEntry[]> }>(`/guest/dictionaries?${qs}`)
    return body.dictionaries
  },
}

/** 选单页行形状（#500 段③）：与模块根 api-types.ts 的 SettlementOrder **形状对齐**
 *  （刻意不跨包 import——mobile 的构建隔离是「整包搬」纪律的一部分）。 */
export interface SettlementLineRow {
  itemCode: string
  itemName: string | null
  /** 批次号（2026-12-17，MO 按批次拆行后每行一个批次；空串 = 无批次） */
  lotNo: string
  lineKey: string
  quantity: number | null
  priceMinor: number
  /** 该行商品的基本单位（2026-12-02）；null = 源数据无单位，页面回落「件」 */
  unitName: string | null
}
/** 访客可见的工单列表行（服务端 `normalizeTicketRow` 出的形状，snake_case + 部分 camel 别名）。 */
export interface TicketListRow {
  id: number
  code: string
  product_name: string
  store_name: string
  store_code: string
  damage_quantity: number
  status: 'pending' | 'completed' | 'cancelled'
  amount_minor: number | null
  remark: string | null
  created_at: string
  processed_at: string | null
}

export type TicketDetailRow = TicketListRow & {
  product_code?: string
  amount_type?: 'ratio' | 'fixed' | null
  refund_ratio?: number | null
  related_order?: string | null
  /** 结算行单位（2026-12-02，建单时冻结）；null = 存量/无单位 */
  settlement_unit?: string | null
  /** 后台处理意见（售后意见）；未处理时为空串 */
  opinion?: string
  attachments?: Array<{ id: number; url: string | null }>
}

export interface SettlementOrderRow {
  orderNo: string
  source: 'transfer' | 'wholesale'
  bizday: string
  createTime: string | null
  lines: SettlementLineRow[]
}

export const after_sales_work_order = {
  /**
   * 选单页数据源（#500 段③，spec §6.1）：`GET /guest/settlement-orders?storeCode=`。
   * 默认返回该店近 30 天的结算单（MO/WO 两族已由发布面归一，本 shim 不感知源数）。
   * 2026-12-28：`opts.q` 非空 / `opts.all` ⇒ 服务端查**全历史**（搜索框搜全历史；
   * 选中搜索命中的历史商品后拉该商品全历史单）。
   */
  async settlementOrders(
    storeCode: string,
    itemCode?: string,
    opts?: { q?: string; all?: boolean },
  ): Promise<SettlementOrderRow[]> {
    const qs = new URLSearchParams({ storeCode })
    // 2026-11-25：按商品过滤（对齐 wuji 的「商品 + 门店」双过滤）——
    // 服务端只回含该商品的行，前端按单分组后每单只呈现匹配行。
    if (itemCode) qs.set('itemCode', itemCode)
    if (opts?.q) qs.set('q', opts.q)
    if (opts?.all) qs.set('all', '1')
    const body = await apiGet<{ orders: SettlementOrderRow[] }>(`/guest/settlement-orders?${qs}`)
    return body.orders
  },

  /**
   * 我的门店工单列表（2026-11-25 门店可见性）：`GET /guest/tickets[?storeCode=]`。
   * 服务端按「我有资格的门店」收窄；`storeCode` 用于多店切换（不在资格集合内 ⇒ 403）。
   */
  async query(params: {
    storeCode?: string; page?: number; size?: number
    /** 商品名模糊（2026-11-26，对齐源「我的工单」的折叠筛选） */
    q?: string
    /** 日期范围（含两端） */
    from?: string; to?: string
  } = {}): Promise<{
    items: TicketListRow[]
    total: number
    page: number
    size: number
  }> {
    const qs = new URLSearchParams()
    if (params.storeCode) qs.set('storeCode', params.storeCode)
    if (params.page) qs.set('page', String(params.page))
    if (params.size) qs.set('size', String(params.size))
    if (params.q) qs.set('q', params.q)
    if (params.from) qs.set('from', params.from)
    if (params.to) qs.set('to', params.to)
    const s = qs.toString()
    return apiGet(`/guest/tickets${s ? `?${s}` : ''}`)
  },

  /** 单条详情：同店才放行（跨店 404 与不存在同形）。 */
  async get(id: number): Promise<TicketDetailRow> {
    return apiGet(`/guest/tickets/${id}`)
  },

  /**
   * 源侧 payload 有 23 个键（含 `order_number` / `related_order` / `damage_amount` /
   * `damage_images` / `damage_video` …），而域端点 `POST /guest/tickets` 收自然键 + 挂原单
   * 行级三元组（#500 段③，spec §6.2）。**只映射这几个，其余丢掉**——不是"以后再补"：
   * 工单号服务端生成、金额按所选结算单行由服务端冻结（§0.3 把「前端算金额」列为要消灭的模式）。
   */
  async create(payload: {
    store_code?: unknown
    item_code?: unknown
    order_no?: unknown
    line_key?: unknown
    damage_quantity?: unknown
    damage_reason?: unknown
    damage_images?: unknown
    /** 到货时间（2026-11-25 对齐 wuji）：前端两控件拼好的 ISO 字符串 */
    arrival_time?: unknown
  } = {}): Promise<{ id: number; code?: string; duplicated?: boolean }> {
    const attachments = Array.isArray(payload.damage_images) ? payload.damage_images : []
    const attachmentIds = attachments
      .map((a) => Number((a as { attachmentId?: unknown } | null)?.attachmentId))
      .filter((n) => Number.isSafeInteger(n) && n > 0)
    try {
      return await apiSend('/guest/tickets', 'POST', {
        clientRequestId: currentClientRequestId(),
        storeCode: String(payload.store_code ?? ''),
        itemCode: String(payload.item_code ?? ''),
        orderNo: String(payload.order_no ?? ''),
        lineKey: String(payload.line_key ?? ''),
        damageQuantity: Number(payload.damage_quantity),
        remark: String(payload.damage_reason ?? ''),
        ...(payload.arrival_time ? { arrivalAt: String(payload.arrival_time) } : {}),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      })
    } catch (e) {
      // 2026-12-03：服务端 400 码翻成人话——原来只显示泛化「提交工单失败」，用户无法自救。
      //   最常见的是 PRICE_NOT_FOUND：页面停留期间发布面重跑 ⇒ 旧 line_key 失效，需重选订单。
      if (e instanceof ApiError) {
        const msg = ({
          STORE_NOT_FOUND: '门店不存在或已停用，请重新选择门店',
          PRODUCT_NOT_FOUND: '商品档案不存在，请重新选择商品',
          PRICE_NOT_FOUND: '订单行已更新，请返回重新选择订单',
          ORDER_STORE_MISMATCH: '订单与所选门店不一致，请重新选择',
          INVALID_BODY: '提交内容不合法，请刷新页面后重试',
          STORE_NOT_AUTHORIZED: '你没有该门店的权限',
        } as Record<string, string>)[e.code]
        if (msg) throw new Error(msg)
      }
      throw e
    }
  },
}
