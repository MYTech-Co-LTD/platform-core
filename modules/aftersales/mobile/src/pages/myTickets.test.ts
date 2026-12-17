// @vitest-environment happy-dom
// myTickets.test.ts — 我的工单：「我的信息」入口（2026-12-17，#3272）。
//
// 为什么要有这个入口：员工调店走「登记页 → 编辑信息 → 提交修改」，而已登记员工此前在应用内
// 进不了登记页（只有未登记时才有「去注册」）⇒ 这条路在生产从未走通。
import { flushPromises, mount } from '@vue/test-utils'
import { Window } from 'happy-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import TDesign from 'tdesign-vue-next'

/**
 * ⚠️ `vi.mock` 的工厂会被提升到文件顶部 ⇒ 工厂里引用的外部变量必须一起 `vi.hoisted`。
 */
const { push, warning } = vi.hoisted(() => ({ push: vi.fn(), warning: vi.fn() }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push }), useRoute: () => ({ query: {} }) }))
vi.mock('@/shims/wuji-data', () => ({
  employee_info: { query: vi.fn() },
  store_info: { query: vi.fn() },
  after_sales_work_order: { query: vi.fn(), get: vi.fn() },
}))
vi.mock('@wujibase/wuji', () => ({
  Message: { success: vi.fn(), warning, error: vi.fn(), info: vi.fn() },
  Confirm: vi.fn(() => ({ hide: vi.fn() })),
}))

import MyTickets from './myTickets.vue'
import { after_sales_work_order, employee_info, store_info } from '@/shims/wuji-data'

// TDesign 组件要显式装上，否则 `<t-card>` 等不渲染成真元素。不要加 stubs（false 是破坏性 no-op）。
const global = { plugins: [TDesign] }

/** 登记者快照（shim 的形状：单店、门店 id = dim_branch.code） */
const REGISTERED = {
  id: 0,
  employee_name: '张三',
  employee_phonenumber: '13800000000',
  store_info: '会泽01',
  status: '通过',
  _ctime: '',
  _mtime: '',
}

beforeEach(() => {
  push.mockClear()
  // Node 22 自带的实验性 `localStorage` 在未开 `--localstorage-file` 时是 undefined，会遮住 happy-dom
  // 的实现 ⇒ 显式换回一个真的 Storage（与 storeEmployeeApproval.test.ts 同一处坑）。
  Object.defineProperty(globalThis, 'localStorage', {
    value: new Window().localStorage,
    configurable: true,
    writable: true,
  })
  localStorage.clear()
  ;(globalThis as unknown as { defineWujiPageMeta?: unknown }).defineWujiPageMeta = vi.fn()
  vi.mocked(employee_info.query).mockReset()
  vi.mocked(store_info.query).mockReset().mockResolvedValue([
    { id: '会泽01', store_name: '熊喵曲靖会泽1店', store_number: '会泽01', is_enabled: '1' },
  ])
  vi.mocked(after_sales_work_order.query).mockReset().mockResolvedValue({ items: [], total: 0, page: 1, size: 20 })
})

describe('我的工单 · 「我的信息」入口', () => {
  it('已登记（单店）⇒ 门店行有「我的信息」，点击进登记页', async () => {
    vi.mocked(employee_info.query).mockResolvedValue([REGISTERED])
    const w = mount(MyTickets, { global })
    await flushPromises()

    const entry = w.findAll('button').find((b) => b.text().includes('我的信息'))
    expect(entry).toBeTruthy()
    await entry!.trigger('click')
    expect(push).toHaveBeenCalledWith({ name: 'register' })
  })

  it('已登记（多店）⇒ 同样有「我的信息」', async () => {
    vi.mocked(employee_info.query).mockResolvedValue([{ ...REGISTERED, store_info: '会泽01,会泽02' }])
    const w = mount(MyTickets, { global })
    await flushPromises()
    expect(w.findAll('button').some((b) => b.text().includes('我的信息'))).toBe(true)
  })

  it('未登记 ⇒ 没有「我的信息」，只有「去注册」', async () => {
    vi.mocked(employee_info.query).mockResolvedValue([])
    const w = mount(MyTickets, { global })
    await flushPromises()
    expect(w.findAll('button').some((b) => b.text().includes('我的信息'))).toBe(false)
    expect(w.text()).toContain('去注册')
  })
})
