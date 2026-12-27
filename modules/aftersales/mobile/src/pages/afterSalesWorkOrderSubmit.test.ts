// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TDesign, { Select } from 'tdesign-vue-next'
import { restoreCryptoRandomUuid, withoutCryptoRandomUuid } from '@/test-utils/old-webview'

/**
 * ⚠️ `vi.mock` 的工厂会被提升到文件顶部 ⇒ 工厂里引用的外部变量**必须**一起 `vi.hoisted`，
 * 否则报 `Cannot access 'X' before initialization`。计划 Task 6 的订正表第 5 条已实证过这一点，
 * 而 Task 8 的测试初稿同样缺这一步 —— 这里按订正执行。
 */
const { replace, back, success, warning, error, woCreate, empQuery, storeQuery, productQuery, settlementOrdersQuery, dictQuery } = vi.hoisted(() => ({
  replace: vi.fn(),
  back: vi.fn(),
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  woCreate: vi.fn(),
  empQuery: vi.fn(),
  storeQuery: vi.fn(),
  productQuery: vi.fn(),
  settlementOrdersQuery: vi.fn(),
  dictQuery: vi.fn(),
}))

vi.mock('vue-router', () => ({ useRouter: () => ({ replace, back }), useRoute: () => ({ query: {} }) }))
vi.mock('@/shims/wuji-data', () => ({
  employee_info: { query: (...a: unknown[]) => empQuery(...a) },
  store_info: { query: (...a: unknown[]) => storeQuery(...a) },
  // 2026-11-25：进页面会预加载一页商品做首屏候选（对齐 wuji 的 loadProducts('')）
  product_archive: { query: async (...a: unknown[]) => productQuery(...a) },
  after_sales_work_order: {
    create: (...a: unknown[]) => woCreate(...a),
    settlementOrders: (...a: unknown[]) => settlementOrdersQuery(...a),
  },
  dictionary: { query: (...a: unknown[]) => dictQuery(...a) },
}))
// F2 的用例要**真**走一次上传失败（失败件留在列表里正是 F2 的前提），所以上传 shim 在这里
// 换成可控替身——其余用例不碰上传，不受影响。
vi.mock('@/shims/wuji-upload', () => ({ uploadImage: vi.fn(), uploadFile: vi.fn() }))
vi.mock('@wujibase/wuji', () => ({
  Message: { success, warning, error, info: vi.fn() },
  Confirm: vi.fn(() => ({ hide: vi.fn() })),
}))

import { uploadFile, uploadImage } from '@/shims/wuji-upload'
import Submit from './afterSalesWorkOrderSubmit.vue'

const up = vi.mocked(uploadImage)
const upFile = vi.mocked(uploadFile)

/** 登记者快照（shim 的形状：`employee_info.query` 回的是**行数组**，未登记回空数组） */
const REGISTERED = {
  id: 1,
  employee_name: '张三',
  employee_phonenumber: '13800000000',
  store_info: '103',
  status: '通过',
  _ctime: '',
  _mtime: '',
}

/** 门店行（shim 的 `StoreRow` 形状，#476 起 `id` = dim_branch.code 自然键） */
const STORE = { id: '103', store_name: '城东店', store_number: '103', is_enabled: '1' }

/** 结算单行（shim 的 `SettlementOrderRow` 形状，#500 段③：金额依据 = 所选行的结算价） */
const ORDER = {
  orderNo: 'MO3120992607050085',
  source: 'transfer' as const,
  bizday: '2026-10-07',
  createTime: '2026-10-07 11:07:31',
  lines: [{ itemCode: 'I001', itemName: '苹果', lotNo: 'LOT-A', lineKey: '0', quantity: 30, priceMinor: 500, unitName: '箱' }],
}

// TDesign 组件要显式装上，否则 `<t-select>` / `<t-card>` 不渲染成真元素。
// ⚠️ **不要**加 `stubs`（Task 6 订正表第 6 条：`false` 是破坏性 no-op stub，会吞掉整棵子树）。
const global = { plugins: [TDesign] }

beforeEach(() => {
  replace.mockClear()
  back.mockClear()
  success.mockClear()
  warning.mockClear()
  error.mockClear()
  woCreate.mockReset().mockResolvedValue({ id: 1 })
  // `uploadImage` 的解析值是 `UploadResult = { id, objectKey }`（wuji-upload.ts）——**没有**
  // `uploadUrl` / `expiresIn`：那两个是**预签名响应**（`PresignResponse`）的键，属于 shim 内部
  // 从 `/guest/attachments` 拿到的那一层，从不外泄。旧 fixture 多带了它们 = 测试替身比真机宽
  // （issue #68 同款漂移，Step 3 收口时被 typecheck 抓出）。
  up.mockReset().mockResolvedValue({ id: 42, objectKey: 'k' })
  upFile.mockReset().mockResolvedValue({ id: 43, objectKey: 'k' })
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:local-preview')
  globalThis.URL.revokeObjectURL = vi.fn()
  empQuery.mockReset()
  dictQuery.mockReset().mockResolvedValue({ damage_reason: [] })
  storeQuery.mockReset().mockResolvedValue([STORE])
  settlementOrdersQuery.mockReset().mockResolvedValue([ORDER])
  ;(globalThis as unknown as { defineWujiPageMeta?: unknown }).defineWujiPageMeta = vi.fn()
  // F2 与「留痕」两条用例会**真**走一次上传失败，页面/composable 按设计往 console.error 写日志——
  // 那是预期内的噪声，静音掉保持输出干净；要断言日志的那条用例直接读这个 spy。
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  restoreCryptoRandomUuid()
  vi.restoreAllMocks()
})

describe('afterSalesWorkOrderSubmit 页面', () => {
  it('未登记 ⇒ 提示 + 跳登记页，且**不发**门店/结算单请求（闸门）', async () => {
    empQuery.mockResolvedValue([])
    mount(Submit, { global })
    await flushPromises()

    expect(warning).toHaveBeenCalledWith('请先完成员工登记')
    expect(replace).toHaveBeenCalledWith({ name: 'register' })
    // 闸门的**第二半**才是它的重点：未登记的人不该看到可选门店 ⇒ 后续请求一个都不发。
    // 只断言 replace 的话，「跳了但还是把门店列表拉回来了」这条漏网。
    expect(storeQuery).not.toHaveBeenCalled()
    expect(settlementOrdersQuery).not.toHaveBeenCalled()
  })

  it('已登记 ⇒ 闸门放行：不跳转，门店加载一次；**单店**进页即自动选定并拉该店订单', async () => {
    empQuery.mockResolvedValue([REGISTERED])
    const w = mount(Submit, { global })
    await flushPromises()

    expect(replace).not.toHaveBeenCalled()
    // 放行的**行为凭据**：主表单渲染出来了（不是停在「正在验证员工信息」那一屏）
    expect(w.text()).toContain('门店')
    expect(w.text()).toContain('订单')
    expect(storeQuery).toHaveBeenCalledTimes(1)
    // 2026-11-26 产品重构：单店员工的「门店」是事实不是选择 ⇒ 进页自动选定并拉订单。
    // 多店仍是他选（本用例夹具是单店）。
    expect(settlementOrdersQuery).toHaveBeenCalledWith(STORE.id, undefined)
  })

  it('附件入口分离：媒体 input 不带 Excel，Excel 走独立 input（才能拉起「文件」选择器）', async () => {
    empQuery.mockResolvedValue([REGISTERED])
    const w = mount(Submit, { global })
    await flushPromises()
    const inputs = w.findAll('input[type="file"]')
    expect(inputs).toHaveLength(2)
    // 微信/系统相册选择器只要收到 image/* 就只给拍照/相册 ⇒ Excel 必须独立、不带媒体类型。
    expect(inputs[0]!.attributes('accept')).toBe('image/*,video/*')
    expect(inputs[0]!.attributes('accept')).not.toContain('.xlsx')
    expect(inputs[1]!.attributes('accept')).toContain('.xlsx')
    // 2026-12-10：两区分开（图片/视频、文件），不再靠一个「表格」小入口。
    expect(w.text()).toContain('图片/视频')
    expect(w.text()).toContain('文件')
  })

  it('选店 ⇒ 按店拉结算单；选单选行 ⇒ 报损数量上界取**选中行**的数量', async () => {
    empQuery.mockResolvedValue([REGISTERED])
    const w = mount(Submit, { global })
    await flushPromises()

    // 未选行 ⇒ 占位符不写上界（行数量为空则不设上限）
    expect(w.find('input[placeholder="数量"]').exists()).toBe(true)

    // 页面里的 Select 顺序：门店 → 结算单 → 商品行。`<t-option>` 在 TDesign 里**不挂载**
    // （Select 从 slot 读 vnode 注册选项），点选这条路走不通，只能自己喂 v-model；
    // `@change` 处理器（拉结算单/清行）也要显式 emit——编程式 v-model 不触发 TDesign 的 change。
    // ⚠️ 行下拉带 `v-if="selectedOrder"` ⇒ **选单之后才挂载**，必须重新查询组件树再喂。
    // 2026-11-26：单店员工**没有门店下拉**（门店是只读标签、自动选定）⇒ 商品(0) → 订单(1)
    expect(settlementOrdersQuery).toHaveBeenCalledWith('103', undefined)
    const selects = w.findAllComponents(Select)
    // 2026-12-17：一行一选（单号|批次行）——订单下拉的值是 `${orderNo}|${lineKey}`
    await selects[1]!.vm.$emit('update:modelValue', `${ORDER.orderNo}|0`)
    await flushPromises()
    // 上界从 placeholder 挪到了 label（「本单共 30 箱」）——比占位符更常驻、更好找；
    // 2026-12-02 起单位来自所选结算行（不再硬编码「件」）。
    expect(w.text()).toContain('本单共 30 箱')
    expect(w.text()).toContain('基本单位')
    // 一个批次一行：商品信息卡显示批次号（2026-12-17）
    expect(w.text()).toContain('批次号')
    expect(w.text()).toContain('LOT-A')
  })

  it('同单跨多批次 ⇒ 选项一行一批（同单号多条）；选第二批次 ⇒ 上界与商品卡批次号跟着变（2026-12-17）', async () => {
    empQuery.mockResolvedValue([REGISTERED])
    const multi = {
      ...ORDER,
      lines: [
        { itemCode: 'I001', itemName: '苹果', lotNo: '20261209150白二带', lineKey: '0-aaaaaaaaaaaa', quantity: 21, priceMinor: 3500, unitName: '公斤' },
        { itemCode: 'I001', itemName: '苹果', lotNo: '20261208144白二带', lineKey: '0-bbbbbbbbbbbb', quantity: 21, priceMinor: 3500, unitName: '公斤' },
      ],
    }
    settlementOrdersQuery.mockResolvedValue([multi])
    const w = mount(Submit, { global })
    await flushPromises()

    const selects = w.findAllComponents(Select)
    await selects[1]!.vm.$emit('update:modelValue', `${multi.orderNo}|0-bbbbbbbbbbbb`)
    await flushPromises()
    // 上界取所选批次的数量（21，不跨批相加）
    expect(w.text()).toContain('本单共 21 公斤')
    expect(w.text()).toContain('20261208144白二带')
  })

  it('订单搜索框输入关键字 ⇒ 传 q 查全历史；清空恢复默认近 30 天（#3340）', async () => {
    empQuery.mockResolvedValue([REGISTERED])
    const w = mount(Submit, { global })
    await flushPromises()
    expect(settlementOrdersQuery).toHaveBeenLastCalledWith(STORE.id, undefined)

    const selects = w.findAllComponents(Select)
    await selects[1]!.vm.$emit('search', 'MO2024')
    await new Promise((r) => setTimeout(r, 350))
    await flushPromises()
    expect(settlementOrdersQuery).toHaveBeenLastCalledWith(STORE.id, undefined, { q: 'MO2024' })

    await selects[1]!.vm.$emit('search', '')
    await new Promise((r) => setTimeout(r, 350))
    await flushPromises()
    expect(settlementOrdersQuery).toHaveBeenLastCalledWith(STORE.id, undefined)
  })

  it('商品搜索命中后选中 ⇒ 订单查询带 all=1（历史商品拉全历史订单，#3340）', async () => {
    empQuery.mockResolvedValue([REGISTERED])
    productQuery.mockReset().mockResolvedValue([{ id: 'I-OLD', product_name: '历史商品' }])
    const w = mount(Submit, { global })
    await flushPromises()

    const selects = w.findAllComponents(Select)
    await selects[0]!.vm.$emit('search', '历史')
    await new Promise((r) => setTimeout(r, 350))
    await flushPromises()
    expect(productQuery).toHaveBeenCalled()

    await selects[0]!.vm.$emit('update:modelValue', 'I-OLD')
    await selects[0]!.vm.$emit('change', 'I-OLD')
    await flushPromises()
    expect(settlementOrdersQuery).toHaveBeenLastCalledWith(STORE.id, 'I-OLD', { all: true })
  })

  /**
   * F2 回归（独立评审）：**列表里有一条附件 ≠ 有一条可提交的附件**。
   *
   * 旧闸门数的是 `attachments.length`（列表长度），而发送侧按 `uploadStatus === 'completed'`
   * 过滤（`useWorkOrderSubmit`）。上传失败的行**留在列表里**（`useFileUpload` 的 failed 分支
   * 不删行）⇒ 闸门放行、过滤后 0 条 ⇒ `wuji-data` 的 `attachmentIds.length > 0 ? … : {}`
   * **不发** attachmentIds ⇒ 服务端 201 建单、**零附件**落库，而页面文案是「请至少上传一个附件」。
   */
  it('F2：列表里只有一条**上传失败**的附件 ⇒ 闸门拦住提交（与发送同口径）', async () => {
    empQuery.mockResolvedValue([REGISTERED])
    const w = mount(Submit, { global })
    await flushPromises()

    // ① 造一条**真**的失败件：驱动文件输入，让上传 reject。失败行按实现留在列表里。
    up.mockRejectedValue(new Error('boom'))
    const input = w.find('input[type="file"]')
    Object.defineProperty(input.element, 'files', {
      value: [new File([new Uint8Array([1])], 'a.jpg', { type: 'image/jpeg' })],
      configurable: true,
    })
    await input.trigger('change')
    await flushPromises()

    // ② 其余必填项填满——不填的话闸门会被**别的**校验先拦下，这条用例就测不到附件闸门。
    //    门店/结算单/行下拉直接喂 v-model + change（`<t-option>` 不挂载，点选走不通，见上一条用例注）。
    //    行下拉带 v-if ⇒ 选单后重查组件树（同上一条用例）。
    // 2026-11-26：单店无门店下拉 ⇒ 商品(0) → 订单(1)；选单后自动选中第一行
    const selects = w.findAllComponents(Select)
    await selects[1]!.vm.$emit('update:modelValue', `${ORDER.orderNo}|0`)
    await w.find('input[placeholder="数量"]').setValue('2')
    await w.find('textarea').setValue('外包装破损')
    await flushPromises()

    // ③ 点提交
    //    点之前的这条断言是本用例的**质量闸门**：`warning` 一律出自页面的必填校验 ⇒
    //    它一次没响过，等于「门店/单行/数量/原因都填合格了」。少了它，本用例可能因为
    //    「前面某个校验先响了」而红——那是红得不是地方，修好附件闸门它也不会变绿。
    expect(warning).not.toHaveBeenCalled()

    const submit = w.findAll('button').find((b) => b.text().includes('提交工单'))!
    await submit.trigger('click')
    await flushPromises()

    // 闸门必须拦住：一条 failed 的附件**不是**「至少一个附件」。
    // 先断 `woCreate`：它一旦被调用，就说明闸门**放行**了（失败信息里带调用次数，
    // 一眼能分辨「闸门没拦住」与「某个前置校验提前拦下」这两种红）。
    expect(woCreate).not.toHaveBeenCalled()
    expect(warning).toHaveBeenCalledWith('请至少上传一个附件')
  })

  it('#3338：已有图片传完但视频仍在上传 ⇒ 提交被拦（否则跳页会中止在途 PUT）', async () => {
    empQuery.mockResolvedValue([REGISTERED])
    const w = mount(Submit, { global })
    await flushPromises()

    // 选两张：第一张图片立即完成（满足「至少一个附件」），第二段视频卡在 uploading。
    let resolveVideo!: (v: { id: number; objectKey: string }) => void
    const videoPending = new Promise<{ id: number; objectKey: string }>((res) => {
      resolveVideo = res
    })
    upFile.mockReturnValue(videoPending)
    const input = w.find('input[type="file"]')
    Object.defineProperty(input.element, 'files', {
      value: [
        new File([new Uint8Array([1])], 'a.jpg', { type: 'image/jpeg' }),
        new File([new Uint8Array([1])], 'v.mp4', { type: 'video/mp4' }),
      ],
      configurable: true,
    })
    await input.trigger('change')
    await vi.waitFor(() => expect(upFile).toHaveBeenCalledTimes(1))

    // 填满其余必填项
    const selects = w.findAllComponents(Select)
    await selects[1]!.vm.$emit('update:modelValue', `${ORDER.orderNo}|0`)
    await w.find('input[placeholder="数量"]').setValue('2')
    await w.find('textarea').setValue('外包装破损')
    await flushPromises()
    expect(warning).not.toHaveBeenCalled()

    const submit = w.findAll('button').find((b) => b.text().includes('提交工单'))!
    await submit.trigger('click')
    await flushPromises()

    expect(woCreate).not.toHaveBeenCalled()
    expect(warning).toHaveBeenCalledWith('请等待附件上传完成后再提交')

    resolveVideo({ id: 43, objectKey: 'k' })
    await flushPromises()
  })

  // ── 旧 WebView 兼容（#3319）────────────────────────────────────────────────────
  // 2026-12-19 生产：iPhone iOS 15.2.1 的微信里选图即弹「文件 X 上传失败」、附件区一直是空的，
  // 而服务端一条预签名请求都没收到——`addAttachment` 第一行的 `crypto.randomUUID`（Safari 15.4
  // 才有）调用即抛。这里把生产的那一步原样走一遍：真页面 + 真 composable，只换掉网络 shim。
  it('旧 WebView（没有 crypto.randomUUID，iOS < 15.4 的微信）：选图 ⇒ 上传成功、缩略图入列、不弹「上传失败」', async () => {
    withoutCryptoRandomUuid()
    empQuery.mockResolvedValue([REGISTERED])
    const w = mount(Submit, { global })
    await flushPromises()

    const input = w.find('input[type="file"]')
    Object.defineProperty(input.element, 'files', {
      value: [new File([new Uint8Array([1])], '2E9B2CAD.jpeg', { type: 'image/jpeg' })],
      configurable: true,
    })
    await input.trigger('change')
    await flushPromises()

    expect(up).toHaveBeenCalledTimes(1)
    expect(w.find('.upload-wrapper img').attributes('src')).toBe('blob:local-preview')
    expect(w.text()).not.toContain('上传失败')
    expect(error).not.toHaveBeenCalled()
  })

  it('上传抛错 ⇒ 把文件名和**真实异常对象**写到 console.error（不再只剩一句「上传失败」）', async () => {
    empQuery.mockResolvedValue([REGISTERED])
    const w = mount(Submit, { global })
    await flushPromises()
    const err = vi.mocked(console.error)
    err.mockClear()

    up.mockRejectedValue(new Error('boom-原因'))
    const input = w.find('input[type="file"]')
    Object.defineProperty(input.element, 'files', {
      value: [new File([new Uint8Array([1])], 'a.jpg', { type: 'image/jpeg' })],
      configurable: true,
    })
    await input.trigger('change')
    await flushPromises()

    expect(error).toHaveBeenCalledWith('文件 a.jpg 上传失败')
    const logged = err.mock.calls.filter((args) => args.includes('a.jpg'))
    expect(logged.length).toBeGreaterThan(0)
    expect(logged.some((args) => args.some((a) => a instanceof Error && a.message === 'boom-原因'))).toBe(true)
  })

  it('源码里没有旧商品选择 / 订单明细 / 前端 OAuth / 附件的死 url 残留', async () => {
    // ⚠️ 走 vite 的 `?raw` 而**不是** `readFileSync(new URL(…, import.meta.url))`：happy-dom 环境下
    // `import.meta.url` 不是 file: 协议，Node 的 readFileSync 会抛 `The URL must be of scheme file`
    // （实测；计划 Task 8 初稿就是那个写法）。`?raw` 是 vitest 一等公民，Task 6 已用它跑绿。
    const src = (await import('./afterSalesWorkOrderSubmit.vue?raw')).default as string

    // ② 旧订单明细块与旧商品下拉都已退役（#500 段③：换「选店 → 选结算单 → 选行」三级）
    expect(src).not.toContain('currentOrder')
    expect(src).not.toContain('outbound_detail')
    expect(src).not.toContain('generateOrderNumber')
    // 2026-11-25：商品选择回来了（对齐 wuji 的「商品 → 门店 → 订单」），故不再禁止 selectedProduct；
    // 但仍禁止**旧的** `<t-option :value="product">` 形状（那是源侧 product_archive 直绑对象）

    expect(src).not.toContain(':value="product"')
    // 新选择面的绑定形状（2026-12-17，一行一选）：选项值 = `${orderNo}|${lineKey}` 稳定字符串；
    // 价格随单冻结的提示在场
    expect(src).toContain(':value="opt.value"')
    expect(src).toContain('|${line.lineKey}')
    expect(src).toContain('随单冻结')
    // ④ 页内前端微信 OAuth 是**整体删除**，不是被条件分支藏起来
    expect(src).not.toContain('open.weixin.qq.com')
    expect(src).not.toContain('wechat_openid')
    expect(src).not.toContain('window.w')
    // ⑥ 已完成附件的渲染必须走 previewUrl：域侧附件行上没有可读 url，
    //    留着 `.url` 那两处的症状是「附件上传成功但缩略图空白」。
    expect(src).not.toContain('attachment.url')
    // 2026-12-10：附件分两区后循环变量是 `item.a`（a = 附件行，index = 原数组下标）。
    expect(src).toContain('item.a.previewUrl')
  })
})
