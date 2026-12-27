import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreCryptoRandomUuid, UUID_V4_RE, withoutCryptoRandomUuid } from '@/test-utils/old-webview'
// ApiError 也从被 mock 的模块里取（下面的工厂把它换成了一个最小实现）——测试断言的是
// 「409 APPROVAL_PENDING 被翻成中文文案」这个行为，不是 ApiError 的实现。
import { ApiError, apiGet, apiSend } from './http'
import { after_sales_work_order, employee_info, employee_info_approve, identity_link, product_archive, store_info } from './wuji-data'

vi.mock('./http', () => ({
  apiGet: vi.fn(),
  apiSend: vi.fn(),
  ApiError: class MockApiError extends Error {
    constructor(readonly status: number, readonly code: string) { super(code) }
  },
}))

const get = vi.mocked(apiGet)
const send = vi.mocked(apiSend)

beforeEach(() => {
  get.mockReset()
  send.mockReset()
})
afterEach(() => restoreCryptoRandomUuid())

describe('store_info.query', () => {
  it('登记页形状（OR 里是名字）⇒ 转成 q+exact=1 精确搜索，行翻成源侧 snake_case', async () => {
    get.mockResolvedValue({ items: [{ code: '107', name: '城东店', enable: true, address: 'a', phone: 'p' }], total: 1, page: 1, size: 20 })
    const rows = await store_info.query({ filter: { OR: [{ store_name__eq: '城东' }, { store_number__eq: '城东' }] }, sort: 'store_name' })
    // exact=1（2026-11-24，#2762）：源侧 __eq 语义 = 精确等值——翻译必须带上，
    // 否则降级成 ilike 模糊，访客用一个品牌词就能枚举门店（保密口径破坏）
    expect(get).toHaveBeenCalledWith('/guest/stores?q=%E5%9F%8E%E4%B8%9C&exact=1')
    expect(rows[0]).toMatchObject({ id: '107', store_number: '107', store_name: '城东店', is_enabled: '1' })
  })

  it('提交页形状（OR 里是 id）⇒ 转成 codes，并显式带 size=100（服务端默认每页 20，不带就截断）', async () => {
    get.mockResolvedValue({ items: [], total: 0, page: 1, size: 100 })
    await store_info.query({ filter: { is_enabled__eq: '1', OR: [{ id__eq: '103' }, { id__eq: '105' }] } })
    expect(get).toHaveBeenCalledWith('/guest/stores?codes=103%2C105&size=100')
  })

  it('★ 按编码取门店不截断（#3311）：250 个编码 ⇒ 分 3 批、每批 ≤100 且带 size=100，250 行全回来', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `S${String(i + 1).padStart(3, '0')}`)
    // 替身按**服务端真实语义**工作：只回 `codes` 里要的那几家，最多 `size` 条
    get.mockImplementation(async (url: string) => {
      const q = new URLSearchParams(url.slice(url.indexOf('?') + 1))
      const codes = (q.get('codes') ?? '').split(',').filter(Boolean)
      const size = Number(q.get('size') ?? 20)
      return {
        items: codes.slice(0, size).map((code) => ({ code, name: `门店${code}`, enable: true, address: '', phone: '' })),
        total: codes.length, page: 1, size,
      }
    })
    const rows = await store_info.query({ filter: { OR: ids.map((id) => ({ id__eq: id })) } })

    expect(get).toHaveBeenCalledTimes(3)
    const sizes = get.mock.calls.map((call) => {
      const q = new URLSearchParams(call[0].slice(call[0].indexOf('?') + 1))
      expect(q.get('size')).toBe('100')
      return (q.get('codes') ?? '').split(',').length
    })
    // 100 + 100 + 50：每批都不超过服务端的单页上界
    expect(sizes).toEqual([100, 100, 50])
    expect(rows.map((r) => r.id)).toEqual(ids)
  })

  it('★ 回归对照：不显式带 size 时服务端只回前 20 条（上面那条用例防的就是这个）', async () => {
    get.mockImplementation(async (url: string) => {
      const q = new URLSearchParams(url.slice(url.indexOf('?') + 1))
      const codes = (q.get('codes') ?? '').split(',').filter(Boolean)
      const size = Number(q.get('size') ?? 20)
      return { items: codes.slice(0, size).map((code) => ({ code, name: code, enable: true, address: '', phone: '' })), total: codes.length, page: 1, size }
    })
    // 25 个编码：旧实现（一次请求、不带 size）只会拿到 20 家
    const ids = Array.from({ length: 25 }, (_, i) => `S${String(i + 1).padStart(3, '0')}`)
    const rows = await store_info.query({ filter: { OR: ids.map((id) => ({ id__eq: id })) } })
    expect(rows).toHaveLength(25)
  })

  it('OR 为空数组（集合为空的真实形态）⇒ 仍然走 codes=，绝不回落成「查全部」', async () => {
    get.mockResolvedValue({ items: [], total: 0, page: 1, size: 20 })
    await store_info.query({ filter: { OR: [] } })
    // 空集：`codes=`（服务端按空集处理），**不是**不带参数的「不过滤」
    expect(get).toHaveBeenCalledWith('/guest/stores?codes=')
  })

  it('OR 里的 id__eq 是空串/非字符串 ⇒ 抛（坏值不被静默吞掉；#476 起为 code 自然键）', async () => {
    await expect(store_info.query({ filter: { OR: [{ id__eq: '' }] } })).rejects.toThrow(/不是非空字符串/)
    await expect(store_info.query({ filter: { OR: [{ id__eq: 3 }] } })).rejects.toThrow(/不是非空字符串/)
  })

  it('OR 里的 store_name__eq 是空串 ⇒ 抛（空搜索词会退化成「查全部」，不猜、不静默降级）', async () => {
    await expect(store_info.query({ filter: { OR: [{ store_name__eq: '' }] } })).rejects.toThrow(/空搜索词/)
    // 「抛」还要配上「没发请求」：只断 reject 的话，一个「先发了全量请求再抛」的实现照样绿。
    expect(get).not.toHaveBeenCalled()
  })

  it('认不出的 filter ⇒ 抛（不猜、不静默降级成全量）', async () => {
    await expect(store_info.query({ filter: { foo__eq: 1 } })).rejects.toThrow(/认不出的 filter/)
  })
})

describe('employee_info.query', () => {
  it('未登记 ⇒ 空数组（源侧靠 employees[0] 为空判「没登记」）', async () => {
    get.mockResolvedValue({ registration: null, hasPendingApproval: false })
    expect(await employee_info.query({ filter: { openId__eq: 'o1' } })).toEqual([])
  })

  it('已登记 ⇒ 一行，门店 id 用逗号串（源侧就是这个形状）', async () => {
    get.mockResolvedValue({ registration: { name: '张三', phone: '138', storeCodes: ['103', '105'] }, hasPendingApproval: false })
    const rows = await employee_info.query({ filter: { openId__eq: 'o1' } })
    expect(rows[0]).toMatchObject({ employee_name: '张三', employee_phonenumber: '138', store_info: '103,105', status: '通过' })
  })

  it('filter 里的 openid 被忽略——身份只由 session 给', async () => {
    get.mockResolvedValue({ registration: null, hasPendingApproval: false })
    await employee_info.query({ filter: { openId__eq: '别人的-openid' } })
    expect(get).toHaveBeenCalledWith('/guest/me/registration')
  })
})

describe('employee_info_approve', () => {
  it('query：hasPendingApproval=true ⇒ 非空（源侧据此提示「已有待审批」）', async () => {
    get.mockResolvedValue({ registration: null, hasPendingApproval: true })
    expect(await employee_info_approve.query({ filter: { openid__eq: 'o1', status__eq: '待审批' } })).toHaveLength(1)
  })

  it('create：把表单目标值映射成域端点的 {name, phone, storeCodes}（**字符串数组**，端点 TargetBody 收 dim code 自然键）', async () => {
    send.mockResolvedValue({ id: 1 })
    await employee_info_approve.create({
      approvetype: '注册',
      approveinfo: { employee_name: '张三', employee_phonenumber: '138', store_info: '3,5' },
    })
    expect(send).toHaveBeenCalledWith('/guest/employee-approvals', 'POST', {
      name: '张三', phone: '138', storeCodes: ['3', '5'],
    })
  })

  it('create：字母数字混合 code（如「凤庆01」）原样保留——**禁止 Number 化**（2026-11-24 真机事故：Number(\'凤庆01\')=NaN 被 filter ⇒ storeIds 空数组 ⇒ INVALID_BODY）', async () => {
    send.mockResolvedValue({ id: 1 })
    await employee_info_approve.create({
      approveinfo: { employee_name: '张三', employee_phonenumber: '138', store_info: ['凤庆01', '102'] },
    })
    expect(send).toHaveBeenCalledWith('/guest/employee-approvals', 'POST', {
      name: '张三', phone: '138', storeCodes: ['凤庆01', '102'],
    })
  })

  it('create：只提交目标值（**不发 old_info/new_info**——差异由服务端算，spec §2.5 纪律②）', async () => {
    send.mockResolvedValue({ id: 1 })
    await employee_info_approve.create({ approveinfo: { employee_name: '张三', employee_phonenumber: '138', store_info: '3' } })
    const body = send.mock.calls[0]![2] as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['name', 'phone', 'storeCodes'])
  })

  it('create：服务端 409 APPROVAL_PENDING ⇒ 翻成源侧那句文案（页面 catch 分支不用改）', async () => {
    send.mockRejectedValue(new ApiError(409, 'APPROVAL_PENDING'))
    await expect(
      employee_info_approve.create({ approveinfo: { employee_name: '张', employee_phonenumber: '1', store_info: '' } }),
    ).rejects.toThrow('您已有待审批的申请')
  })
})

describe('product_archive.query', () => {
  it('把域侧分页翻成源侧「一次拿完」：按 page 循环直到收齐 total', async () => {
    get
      .mockResolvedValueOnce({ items: [{ id: 1, name: 'P1', spec: null, basicQuantity: 10, basicUnitPriceMinor: 500 }], total: 2, page: 1, size: 100 })
      .mockResolvedValueOnce({ items: [{ id: 2, name: 'P2', spec: null, basicQuantity: 20, basicUnitPriceMinor: 600 }], total: 2, page: 2, size: 100 })
    const rows = await product_archive.query({ filter: { status__eq: 1 }, sort: 'product_name', pageSize: 1000 })
    expect(rows.map((r) => r.product_name)).toEqual(['P1', 'P2'])
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('已知门店 + 搜索词 ⇒ 走 /guest/settlement-products（档案 ∪ 门店全历史名称）', async () => {
    get.mockResolvedValue({
      items: [{ code: '3001', name: '苹果', aliases: ['红富士苹果'] }],
      total: 1,
    })
    const rows = await product_archive.query({
      filter: { product_name__contains: '红富士' },
      storeCode: '101',
    })
    expect(rows[0]).toMatchObject({
      id: '3001', product_name: '苹果', aliases: ['红富士苹果'],
    })
    const url = get.mock.calls[0]![0] as string
    expect(url.startsWith('/guest/settlement-products?')).toBe(true)
    expect(url).toContain('storeCode=101')
    expect(url).toContain('q=%E7%BA%A2%E5%AF%8C%E5%A3%AB')
  })

  it('不带门店 + 搜索词 ⇒ 也走 /guest/settlement-products 且不带 storeCode（服务端按我可见门店搜）', async () => {
    get.mockResolvedValue({ items: [], total: 0, page: 1, size: 0 })
    await product_archive.query({ filter: { product_name__contains: '螺栓', status__eq: 1 } })
    // ⚠️ 断言**不锁参数顺序**：`q` 与 `page`/`size` 谁在前是实现细节（URLSearchParams 的
    // 插入序），把它钉进测试只会在重构时无谓地红。钉「带上了哪些参数」才是契约。
    const url = get.mock.calls[0]![0] as string
    expect(url.startsWith('/guest/settlement-products?')).toBe(true)
    expect(url).not.toContain('storeCode=')
    expect(url).toContain('q=%E8%9E%BA%E6%A0%93')
  })

  it('无搜索词（首屏预加载）仍走 /guest/products 分页', async () => {
    get.mockResolvedValue({ items: [], total: 0, page: 1, size: 100 })
    await product_archive.query({ pageSize: 100, singlePage: true })
    expect((get.mock.calls[0]![0] as string).startsWith('/guest/products?')).toBe(true)
  })
})

describe('after_sales_work_order.settlementOrders', () => {
  it('默认：只带 storeCode/itemCode（服务端近 30 天）', async () => {
    get.mockResolvedValue({ orders: [] })
    await after_sales_work_order.settlementOrders('101', 'I001')
    const url = get.mock.calls[0]![0] as string
    const q = new URLSearchParams(url.slice(url.indexOf('?') + 1))
    expect(url.startsWith('/guest/settlement-orders?')).toBe(true)
    expect(q.get('storeCode')).toBe('101')
    expect(q.get('itemCode')).toBe('I001')
    expect(q.get('q')).toBeNull()
    expect(q.get('all')).toBeNull()
  })

  it('q 搜索 / all=1 全历史参数透传（#3340）', async () => {
    get.mockResolvedValue({ orders: [] })
    await after_sales_work_order.settlementOrders('101', 'I001', { q: 'MO2024', all: true })
    const url = get.mock.calls[0]![0] as string
    const q = new URLSearchParams(url.slice(url.indexOf('?') + 1))
    expect(q.get('q')).toBe('MO2024')
    expect(q.get('all')).toBe('1')
  })
})

describe('identity_link（账户统一 Task 9）', () => {
  it('query：挂 /guest/me/registration 的 identity 字段上，视图原样透传', async () => {
    const view = { bound: true, status: 'active', boundVia: 'auto', accountMasked: '138****00' }
    get.mockResolvedValue({ registration: null, hasPendingApproval: false, identity: view })
    expect(await identity_link.query()).toEqual(view)
    expect(get).toHaveBeenCalledWith('/guest/me/registration')
  })

  it('query：identity 为 null（无绑定/非两态）⇒ null 透传（不造默认值）', async () => {
    get.mockResolvedValue({ registration: null, hasPendingApproval: false, identity: null })
    expect(await identity_link.query()).toBeNull()
  })

  it('dispute：POST /guest/me/identity/dispute，透传 {disputed} 的布尔', async () => {
    send.mockResolvedValue({ disputed: true })
    expect(await identity_link.dispute()).toBe(true)
    expect(send).toHaveBeenCalledWith('/guest/me/identity/dispute', 'POST', {})
  })
})

describe('after_sales_work_order.create', () => {
  it('只映射域端点收的那几个字段，且带上 sessionStorage 里的幂等键', async () => {
    sessionStorage.clear()
    send.mockResolvedValue({ id: 9, code: 'AS-00000009', status: 'pending', duplicated: false })
    // 源侧 payload 共 23 个键，这里**刻意多传**几个源侧字段，钉住「多传的被丢掉」。
    //
    // ⚠️ 用 `Record<string, unknown>` 承接而不是字面量直传（issue #68 Step 3）：`create` 的形参
    // **有意**只声明它真正读的 5 个键——真调用点 `useWorkOrderSubmit.ts` 也只传这 5 个 ⇒
    // 字面量多带键会被 TS 的新鲜度检查（excess property check）拦下。**那是对的检查**，不该
    // 为让测试绿去给生产签名加索引签名（那等于宣称域端点收这些字段，与 §2.2 相反）。
    // 而源侧 payload 的形状本就不受本仓控制 ⇒ 先落成一个「源侧 payload 对象」再传，
    // 正是这条路径的真实形态。
    const sourceSidePayload: Record<string, unknown> = {
      store_code: 'S01', item_code: 'I001', order_no: 'MO3120992607050085', line_key: '0',
      damage_quantity: 2, damage_reason: '破损',
      damage_images: [{ attachmentId: 11 }, { attachmentId: 12 }],
      // 下面这些源侧字段域端点**不收**，必须被丢掉（不是拼进 body）
      order_number: 'YYMMDD00001', related_order: 3, damage_amount: 1000,
    }
    await after_sales_work_order.create(sourceSidePayload)
    const body = send.mock.calls[0]![2] as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['attachmentIds', 'clientRequestId', 'damageQuantity', 'itemCode', 'lineKey', 'orderNo', 'remark', 'storeCode'])
    expect(body).toMatchObject({ storeCode: 'S01', itemCode: 'I001', orderNo: 'MO3120992607050085', lineKey: '0', damageQuantity: 2, remark: '破损', attachmentIds: [11, 12] })
    expect(typeof body.clientRequestId).toBe('string')
  })

  it('服务端 400 PRICE_NOT_FOUND ⇒ 翻成可自救提示（订单行已更新）', async () => {
    sessionStorage.clear()
    send.mockRejectedValue(new ApiError(400, 'PRICE_NOT_FOUND'))
    await expect(after_sales_work_order.create({
      store_code: 'S01', item_code: 'I001', order_no: 'MO3120992607050085', line_key: '0', damage_quantity: 1,
    })).rejects.toThrow('订单行已更新')
  })

  it('server 回 duplicated:true ⇒ 视为「已落库」（调用方据此也轮换幂等键）', async () => {
    sessionStorage.clear()
    send.mockResolvedValue({ id: 9, duplicated: true })
    await expect(after_sales_work_order.create({ store_code: 'S01', item_code: 'I001', order_no: 'MO1', line_key: '0', damage_quantity: 1 })).resolves.toMatchObject({ duplicated: true })
  })

  // #3319：造幂等键的 `crypto.randomUUID` 在 Safari / iOS 15.4 才有 ⇒ 旧微信里**提交也发不出去**
  // （与上传同一个坑，所以钉两条：上传在 wuji-upload.test.ts，提交在这里）。
  it('没有 crypto.randomUUID（iOS < 15.4 的微信）⇒ 提交照发，幂等键是兜底出来的 v4', async () => {
    withoutCryptoRandomUuid()
    sessionStorage.clear()
    send.mockResolvedValue({ id: 9, duplicated: false })
    await after_sales_work_order.create({ store_code: 'S01', item_code: 'I001', order_no: 'MO1', line_key: '0', damage_quantity: 1 })
    expect(send).toHaveBeenCalledTimes(1)
    const body = send.mock.calls[0]![2] as Record<string, unknown>
    expect(body.clientRequestId).toMatch(UUID_V4_RE)
    expect(body.clientRequestId).toBe(sessionStorage.getItem('aftersales.clientRequestId'))
  })
})
