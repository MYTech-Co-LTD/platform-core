// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Outlet, RouterProvider, createMemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@platform/sdk/web', () => ({ platformFetch: vi.fn() }))

import { platformFetch } from '@platform/sdk/web'
import GoalsConsolePage from './index'

const fetchMock = vi.mocked(platformFetch)

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const scheme = {
  key: 'monthly_store_sale', label: '门店月度销售目标', version: 1, status: 'published',
  dimensions: ['branch_num'],
  targetSource: { formDef: 'goal-monthly-store', valueFields: { sale: 'target_sale' } },
  actuals: { sale: 'lemeng:retail:sales' }, updatedAt: '2026-12-01T00:00:00Z',
}
const period = {
  schemeKey: 'monthly_store_sale', period: '2026-12', reportId: 'rep-1',
  state: 'open', closedAt: null,
}

function renderAt(scopes: string[]): void {
  const router = createMemoryRouter([
    {
      path: '/console',
      element: <Outlet context={{ session: { scopes } }} />,
      children: [{ path: 'goals', element: <GoalsConsolePage /> }],
    },
  ], { initialEntries: ['/console/goals'] })
  render(<RouterProvider router={router} />)
}

beforeEach(() => { fetchMock.mockReset() })
afterEach(cleanup)

describe('目标页', () => {
  it('渲染方案/期；报表与填报链接可点', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/modules/goals/schemes') return json({ schemes: [scheme] })
      if (url === '/api/modules/goals/periods') return json({ periods: [period] })
      throw new Error('unexpected ' + url)
    })
    renderAt(['goals:view', 'goals:manage', 'forms:view', 'data:query'])
    await waitFor(() => expect(screen.getAllByText('门店月度销售目标').length).toBeGreaterThan(0))
    expect(screen.getByRole('link', { name: '填报' }))
      .toHaveAttribute('href', '/console/forms/fill/goal-monthly-store')
    expect(screen.getByRole('link', { name: '查看报表' })).toHaveAttribute('href', '/r/rep-1')
  })

  it('reportId 为 null ⇒ 禁用「报表未生成」', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/modules/goals/schemes') return json({ schemes: [scheme] })
      if (url === '/api/modules/goals/periods') return json({ periods: [{ ...period, reportId: null }] })
      throw new Error('unexpected ' + url)
    })
    renderAt(['goals:view', 'forms:view', 'data:query'])
    await waitFor(() => expect(screen.getByRole('button', { name: '报表未生成' })).toBeDisabled())
  })

  it('缺 data:query ⇒ 「查看报表」禁用而不是消失', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/modules/goals/schemes') return json({ schemes: [scheme] })
      if (url === '/api/modules/goals/periods') return json({ periods: [period] })
      throw new Error('unexpected ' + url)
    })
    renderAt(['goals:view', 'forms:view'])
    await waitFor(() => expect(screen.getByRole('button', { name: '查看报表' })).toBeDisabled())
  })

  it('新建期提交 {schemeKey, period}，成功后刷新并提示去填报', async () => {
    let posted: unknown = null
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/modules/goals/schemes') return json({ schemes: [scheme] })
      if (url === '/api/modules/goals/periods' && init?.method === 'POST') {
        posted = JSON.parse(String(init.body))
        return json({ period }, 201)
      }
      if (url === '/api/modules/goals/periods') return json({ periods: [period] })
      throw new Error('unexpected ' + url)
    })
    renderAt(['goals:view', 'goals:manage', 'forms:view'])
    await waitFor(() => expect(screen.getByRole('button', { name: '新建期' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '新建期' }))
    fireEvent.click(await screen.findByRole('button', { name: /确\s*定/ }))
    await waitFor(() => expect(posted).toEqual({
      schemeKey: 'monthly_store_sale',
      period: expect.stringMatching(/^\d{4}-\d{2}$/),
    }))
    expect((await screen.findAllByText(/开期只是登记周期/)).length).toBeGreaterThan(0)
  })
})
