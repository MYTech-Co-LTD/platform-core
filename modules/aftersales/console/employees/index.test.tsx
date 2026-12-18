// employees/index.test.tsx — 人员页：员工档案 + 身份绑定（#2941）。
//
// 审批请求体是 `{ approveStatus }`；身份绑定列从 `/identity-links` 派生，写操作走同一组端点。
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom'

vi.mock('@platform/sdk/web', () => ({ platformFetch: vi.fn() }))
import { platformFetch } from '@platform/sdk/web'
import EmployeesPage from './index'

const m = vi.mocked(platformFetch)
const calls: Array<{ url: string; method?: string; body?: unknown }> = []
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } })

const EMP = {
  id: 1, name: '张三', phone: '13800000000', storeCode: 'S1', openId: 'o1', approveStatus: 'pending',
}
const LINK = {
  id: 11, org: 'test', provider: 'wechat-oa', externalId: 'o1', casdoorName: 'zhangsan',
  status: 'pending', phoneMasked: '138****00', boundVia: 'auto', sourceApprovalId: null,
  disputedAt: null, boundAt: null, revokedAt: null, revokedBy: null, createdAt: '2026-11-27T00:00:00Z',
}
const WECOM = {
  ...LINK, id: 12, provider: 'wecom', externalId: 'w1', status: 'active', boundVia: 'manual',
}

function mockData(links: unknown[] = [LINK, WECOM]) {
  m.mockImplementation(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (init?.method === 'POST') return json({ ok: true })
    if (url.includes('/identity-links')) return json({ items: links })
    if (url.includes('/employees')) return json({ items: [EMP], total: 1, page: 1, size: 100 })
    return json({ error: 'NOT_FOUND' }, 404)
  })
}

/** 带路由上下文的渲染：删除按钮按 `session.scopes` 显隐（与工单页同一套 outlet 约定）。 */
function Shell(props: { scopes: string[] }) {
  return <Outlet context={{ session: { scopes: props.scopes } }} />
}
function renderPage(scopes: string[] = ['aftersales:manage']) {
  return render(
    <MemoryRouter>
      <Routes>
        <Route element={<Shell scopes={scopes} />}>
          <Route index element={<EmployeesPage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  calls.length = 0
  m.mockReset()
  mockData()
})
afterEach(cleanup)

describe('人员页', () => {
  it('列表渲染，待审批显示「通过」「驳回」', async () => {
    render(<EmployeesPage />)
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    expect(screen.getByText('S1')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /通\s*过/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /驳\s*回/ })).toBeInTheDocument()
  })

  it('★ 审批打 POST /employees/:id/approve，体是 { approveStatus: "approved" }', async () => {
    render(<EmployeesPage />)
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /通\s*过/ }))
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.url === '/api/modules/aftersales/employees/1/approve')).toBe(true),
    )
    expect(calls.find((c) => c.url.endsWith('/approve'))!.body).toEqual({ approveStatus: 'approved' })
  })

  it('驳回发的是 approveStatus: "rejected"', async () => {
    render(<EmployeesPage />)
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /驳\s*回/ }))
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/approve'))).toBe(true))
    expect(calls.find((c) => c.url.endsWith('/approve'))!.body).toEqual({ approveStatus: 'rejected' })
  })

  it('★ 身份绑定列：公众号 openid 关联；点开抽屉可确认', async () => {
    render(<EmployeesPage />)
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    // 两个渠道恒列出：公众号 pending 灰色 + 待确认文案；企微 active 通过 casdoorName 链到同一人
    expect(screen.getByText(/公众号.*待确认/)).toBeInTheDocument()
    expect(screen.getByText('企业微信')).toBeInTheDocument()
    expect(screen.getByText(/未归属绑定（0）/)).toBeInTheDocument()

    fireEvent.click(screen.getByText(/公众号.*待确认/))
    await waitFor(() => expect(screen.getByText('张三 · 身份绑定')).toBeInTheDocument())
    expect(screen.getAllByText('o1').length).toBeGreaterThan(0)
    expect(screen.getByText('w1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /确\s*认/ }))
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST'
        && c.url === '/api/modules/aftersales/identity-links/11/confirm')).toBe(true),
    )
    // 等操作后的 reload 落地，避免 teardown 时还有 setState 在排队
    await waitFor(() =>
      expect(calls.filter((c) => c.url === '/api/modules/aftersales/identity-links').length)
        .toBeGreaterThanOrEqual(2),
    )
  })

  it('★ 未归属绑定：openid 匹配不上员工的绑定单独查看', async () => {
    mockData([{ ...LINK, id: 12, externalId: 'o999' }])
    render(<EmployeesPage />)
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    expect(screen.getByText(/未归属绑定（1）/)).toBeInTheDocument()

    fireEvent.click(screen.getByText(/未归属绑定（1）/))
    await waitFor(() => expect(screen.getByText('o999')).toBeInTheDocument())
    expect(screen.getByText(/按公众号 openid 关联员工/)).toBeInTheDocument()
  })

  it('无分页控件（员工量级小；一次拉全）', async () => {
    render(<EmployeesPage />)
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    expect(document.querySelector('.ant-pagination')).toBeNull()
  })
  it('★ /identity-links 503 ⇒ 员工档案仍显示，绑定列降级', async () => {
    m.mockImplementation(async (url: string) => {
      if (url.includes('/identity-links')) return json({ error: 'IDENTITY_LINKS_UNAVAILABLE' }, 503)
      if (url.includes('/employees')) return json({ items: [EMP], total: 1, page: 1, size: 100 })
      return json({ error: 'NOT_FOUND' }, 404)
    })
    render(<EmployeesPage />)
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    expect(screen.getByText('绑定信息不可用')).toBeInTheDocument()
    expect(screen.getByText('身份绑定数据暂不可用，人员档案仍可查看。')).toBeInTheDocument()
  })

  // ── 2026-12-17（#3272）：后台编辑 / 删除 / 筛选 ──
  it('2026-12-17 删除按钮按 aftersales:delete 显隐', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /^删\s*除$/ })).toBeNull()
    cleanup()
    renderPage(['aftersales:manage', 'aftersales:delete'])
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /^删\s*除$/ })).toBeInTheDocument()
  })

  it('★ 编辑：弹窗回填档案，保存打 PUT /employees/:id，体是 { name, phone, storeCodes }', async () => {
    render(<EmployeesPage />)
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /编\s*辑/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByDisplayValue('张三')).toBeInTheDocument()
    expect(within(dialog).getByDisplayValue('13800000000')).toBeInTheDocument()
    fireEvent.change(within(dialog).getByDisplayValue('张三'), { target: { value: '李四' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /保\s*存/ }))
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true))
    const put = calls.find((c) => c.method === 'PUT')!
    expect(put.url).toBe('/api/modules/aftersales/employees/1')
    expect(put.body).toEqual({ name: '李四', phone: '13800000000', storeCodes: ['S1'] })
    // 先刷新再提示：保存后重新拉了一次列表
    expect(calls.filter((c) => c.method === undefined && c.url.includes('/employees')).length).toBeGreaterThanOrEqual(2)
  })

  it('★ 门店多选框：已选很多家时标签折叠成「+N 家」（#3311），保存体仍是全量', async () => {
    const many = Array.from({ length: 12 }, (_, i) => `S${i + 1}`)
    m.mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      if (init?.method === 'PUT') return json({ id: 1 })
      if (url.includes('/identity-links')) return json({ items: [] })
      if (url.includes('/employees')) return json({ items: [{ ...EMP, storeCodes: many }], total: 1, page: 1, size: 100 })
      if (url.includes('/stores')) {
        return json({
          items: many.map((code) => ({ code, name: `门店${code}`, enable: true, address: '', phone: '' })),
          total: many.length, page: 1, size: 100,
        })
      }
      return json({ error: 'NOT_FOUND' }, 404)
    })
    render(<EmployeesPage />)
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /编\s*辑/ }))
    const dialog = await screen.findByRole('dialog')
    // 12 家：只铺前 8 个标签，其余 4 家折成一个占位——选再多也不把弹窗撑高
    await waitFor(() => expect(within(dialog).getByText('+ 4 家')).toBeInTheDocument())
    expect(within(dialog).getByText('门店S1（S1）')).toBeInTheDocument()
    expect(within(dialog).getByText('门店S8（S8）')).toBeInTheDocument()
    expect(within(dialog).queryByText('门店S9（S9）')).not.toBeInTheDocument()
    // 折叠只是显示：保存体仍是全量 12 家
    fireEvent.click(within(dialog).getByRole('button', { name: /保\s*存/ }))
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true))
    expect(calls.find((c) => c.method === 'PUT')!.body).toEqual({ name: '张三', phone: '13800000000', storeCodes: many })
  })

  it('★ 删除：二次确认写清后果，确认后打 DELETE /employees/:id 并刷新', async () => {
    renderPage(['aftersales:manage', 'aftersales:delete'])
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /^删\s*除$/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/重新登记/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: /^删\s*除$/ }))
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true))
    expect(calls.find((c) => c.method === 'DELETE')!.url).toBe('/api/modules/aftersales/employees/1')
  })

  it('关键词筛选：按姓名/手机/门店过滤；无匹配与空态文案不同', async () => {
    render(<EmployeesPage />)
    await waitFor(() => expect(screen.getByText('张三')).toBeInTheDocument())
    const box = screen.getByPlaceholderText('搜索姓名 / 手机号 / 门店')
    fireEvent.change(box, { target: { value: '1380000' } })          // 手机号片段
    expect(screen.getByText('张三')).toBeInTheDocument()
    fireEvent.change(box, { target: { value: 'S1' } })                // 门店编码
    expect(screen.getByText('张三')).toBeInTheDocument()
    fireEvent.change(box, { target: { value: '查无此人' } })
    expect(screen.getByText('没有匹配「查无此人」的员工')).toBeInTheDocument()
    expect(screen.queryByText('张三')).toBeNull()
  })

  it('门店列显示全部门店：多家时标「等 N 家」，并尽量显示门店名而不是裸编码', async () => {
    m.mockImplementation(async (url: string) => {
      if (url.includes('/identity-links')) return json({ items: [] })
      if (url.includes('/employees')) {
        return json({ items: [{ ...EMP, storeCode: 'S1', storeCodes: ['S1', 'S2'] }], total: 1, page: 1, size: 100 })
      }
      if (url.includes('/stores')) {
        return json({ items: [{ code: 'S1', name: '城东店' }, { code: 'S2', name: '城西店' }], total: 2, page: 1, size: 100 })
      }
      return json({ error: 'NOT_FOUND' }, 404)
    })
    render(<EmployeesPage />)
    await waitFor(() => expect(screen.getByText(/等 2 家/)).toBeInTheDocument())
    expect(screen.getByText('城东店')).toBeInTheDocument()
  })
})
