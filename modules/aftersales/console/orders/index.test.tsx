// orders/index.test.tsx — 管理端「订单」页（#3317）：筛选 / 列表 / 详情抽屉 / 空态与错误。
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import dayjs from 'dayjs'

vi.mock('@platform/sdk/web', () => ({ platformFetch: vi.fn() }))
import { platformFetch } from '@platform/sdk/web'
import OrdersPage from './index'

const m = vi.mocked(platformFetch)
const reqs: string[] = []

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const SUMMARY = {
  orderNo: 'MO3120992612160001', source: 'transfer', storeCode: 'S01', storeName: '一号店',
  bizday: '2026-12-16', createTime: '2026-12-16 16:26:13', outTime: '2026-12-16 16:48:26',
  lineCount: 2, quantity: 37, amountMinor: 119000,
}
const DETAIL = {
  ...SUMMARY,
  lines: [
    { itemCode: 'I001', itemName: '苹果', lotNo: 'L1', lineKey: '0', unitName: '箱', quantity: 32, priceMinor: 3625, amountMinor: 116000 },
    { itemCode: 'I002', itemName: '梨', lotNo: 'L2', lineKey: '0', unitName: '箱', quantity: 5, priceMinor: 600, amountMinor: 3000 },
  ],
}
const STORES = {
  items: [
    { code: 'S01', name: '一号店', enable: true, address: null, phone: null, kind: 'branch' },
    { code: 'XCFID-1', name: '腾冲1店', enable: true, address: null, phone: null, kind: 'external' },
  ],
  total: 2, page: 1, size: 100,
}

const defaultFrom = () => dayjs().subtract(29, 'day').format('YYYY-MM-DD')
const defaultTo = () => dayjs().format('YYYY-MM-DD')

function mockList(body: unknown = { items: [SUMMARY], total: 1, page: 1, size: 20 }) {
  m.mockImplementation(async (url: string) => {
    reqs.push(url)
    if (url.includes('/settlement-orders/')) return json(DETAIL)
    if (url.includes('/settlement-orders?')) return json(body)
    if (url.includes('/stores')) return json(STORES)
    return json({ error: 'NOT_FOUND' }, 404)
  })
}

beforeEach(() => {
  reqs.length = 0
  m.mockReset()
  mockList()
})
afterEach(cleanup)

describe('订单页', () => {
  it('默认加载近 30 天：请求带 from/to/page/size，列表展示汇总列（类型中文、金额整数分→元）', async () => {
    render(<OrdersPage />)
    await screen.findByText('MO3120992612160001')
    const listUrl = reqs.find((u) => u.includes('/settlement-orders?'))!
    expect(listUrl).toContain(`from=${defaultFrom()}`)
    expect(listUrl).toContain(`to=${defaultTo()}`)
    expect(listUrl).toContain('page=1')
    expect(listUrl).toContain('size=20')
    expect(screen.getByText('共 1 单')).toBeInTheDocument()

    const row = screen.getByText('MO3120992612160001').closest('tr')!
    expect(within(row).getByText('调出单')).toBeInTheDocument()
    expect(within(row).getByText('一号店')).toBeInTheDocument()
    expect(within(row).getByText('S01')).toBeInTheDocument()
    expect(within(row).getByText('2026-12-16')).toBeInTheDocument()
    expect(within(row).getByText('2026-12-16 16:48:26')).toBeInTheDocument()
    expect(within(row).getByText('37')).toBeInTheDocument()
    expect(within(row).getByText('¥1190.00')).toBeInTheDocument()
  })

  it('关键字搜索 + 重置：q 进请求，重置回到默认近 30 天且无 q', async () => {
    render(<OrdersPage />)
    await screen.findByText('MO3120992612160001')
    const input = screen.getByPlaceholderText('单号 / 商品名称或编码')
    fireEvent.change(input, { target: { value: 'MO3120' } })
    fireEvent.click(screen.getByRole('button', { name: /查\s*询/ }))
    await waitFor(() => expect(reqs.some((u) => u.includes('q=MO3120'))).toBe(true))
    const searched = reqs.filter((u) => u.includes('q=MO3120')).pop()!
    expect(searched).toContain('page=1')
    expect(searched).toContain(`from=${defaultFrom()}`)

    fireEvent.click(screen.getByRole('button', { name: /重\s*置/ }))
    await waitFor(() => {
      const last = reqs.filter((u) => u.includes('/settlement-orders?')).pop()!
      expect(last).not.toContain('q=')
      expect(last).toContain(`from=${defaultFrom()}`)
    })
  })

  it('类型 / 门店筛选：下拉选中后查询，请求带 source / storeCode', async () => {
    render(<OrdersPage />)
    await screen.findByText('MO3120992612160001')
    await waitFor(() => expect(reqs.some((u) => u.includes('/stores'))).toBe(true))
    const combos = screen.getAllByRole('combobox')
    // 第 0 个 = 类型；选「批发单」
    fireEvent.mouseDown(combos[0]!)
    fireEvent.click(await screen.findByText('批发单'))
    // 第 1 个 = 门店；选「腾冲1店（XCFID-1）· 外部客户」
    fireEvent.mouseDown(combos[1]!)
    fireEvent.click(await screen.findByText('腾冲1店（XCFID-1）· 外部客户'))
    fireEvent.click(screen.getByRole('button', { name: /查\s*询/ }))
    await waitFor(() => expect(reqs.some((u) => u.includes('source=wholesale'))).toBe(true))
    const last = reqs.filter((u) => u.includes('/settlement-orders?')).pop()!
    expect(last).toContain('source=wholesale')
    expect(last).toContain('storeCode=XCFID-1')
    expect(last).toContain('page=1')
  })

  it('点单号打开抽屉：打详情接口，展示单头与明细行（批次/商品/单价/金额）', async () => {
    render(<OrdersPage />)
    await screen.findByText('MO3120992612160001')
    fireEvent.click(screen.getByText('MO3120992612160001'))
    await waitFor(() => expect(reqs.some((u) => u.endsWith('/settlement-orders/MO3120992612160001'))).toBe(true))
    await screen.findByText('批次号')
    // 列表表头 + 抽屉单头都叫「出库时间」
    expect(screen.getAllByText('出库时间').length).toBeGreaterThanOrEqual(2)
    expect(screen.getAllByText('2026-12-16 16:48:26').length).toBeGreaterThan(1)
    expect(screen.getByText('L1')).toBeInTheDocument()
    expect(screen.getByText('L2')).toBeInTheDocument()
    expect(screen.getByText('苹果')).toBeInTheDocument()
    expect(screen.getByText('梨')).toBeInTheDocument()
    expect(screen.getByText('¥36.25')).toBeInTheDocument()
    expect(screen.getByText('¥1160.00')).toBeInTheDocument()
    expect(screen.getByText('¥30.00')).toBeInTheDocument()
  })

  it('空态区分：无筛选「还没有结算单数据」，有搜索「没有匹配的结算单」', async () => {
    mockList({ items: [], total: 0, page: 1, size: 20 })
    render(<OrdersPage />)
    await screen.findByText('还没有结算单数据。数据面发布后会出现在这里。')

    const input = screen.getByPlaceholderText('单号 / 商品名称或编码')
    fireEvent.change(input, { target: { value: 'zzz' } })
    fireEvent.click(screen.getByRole('button', { name: /查\s*询/ }))
    await screen.findByText('没有匹配的结算单，请调整筛选条件。')
  })

  it('列表接口失败：Alert 显示错误码文案，不白屏', async () => {
    m.mockImplementation(async (url: string) => {
      reqs.push(url)
      if (url.includes('/settlement-orders?')) return json({ error: 'INVALID_SOURCE' }, 400)
      if (url.includes('/stores')) return json(STORES)
      return json({ error: 'NOT_FOUND' }, 404)
    })
    render(<OrdersPage />)
    await screen.findByText('类型筛选不合法')
  })
})
