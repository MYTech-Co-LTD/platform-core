# 目标 console（只读方案/期 + 新建期）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 goals 模块增加控制台入口「目标」：展示方案与各期状态、新建期，并链到填报与目标报表。

**Architecture:** 报表实例 id 由 `goal-period-report.mjs` 回写到 `goals.goal_period.report_id`，`GET /periods` 直接返回；console 只调 goals API，不再按标题跨模块解析报表。页面是单个 React 组件 + 两张表 + 一个新建期弹窗。

**Tech Stack:** Hono + pg（模块 API）、React 19 + antd 6 + react-router-dom（console）、vitest（node + happy-dom）。

## Global Constraints

- 报表绑定只认 `goal_period.report_id`；**不做标题解析**、不调用 `/api/modules/data/reports`。
- 第一版**不提供关闭期**；`state=closed` 只展示。
- 写操作只有 `POST /api/modules/goals/periods`（`goals:manage`）。
- 报表链接 `/r/<reportId>`；填报链接 `/console/forms/fill/<formDef>`。
- 缺 `data:query` / `forms:view` 时链接显示禁用态，不隐藏。
- 迁移必须幂等（`add column if not exists`）；页面文案遵循 `docs/design/console-ui-conventions.md`。
- 不新增其它后端端点；不改方案 CRUD。

---

### Task 1: `goal_period.report_id` 迁移与 `/periods` 返回

**Files:**
- Create: `modules/goals/migrations/003_goal_period_report.sql`
- Modify: `modules/goals/routes.ts`（`PeriodDbRow` / `periodJson` / 三处 SELECT 与 RETURNING）
- Test: `modules/goals/migrations.test.ts`、`modules/goals/routes.test.ts`（新建）

**Interfaces:**
- Produces: `GET /api/modules/goals/periods` 每项多一个 `reportId: string | null`。
- Produces: `POST /periods`、`POST /periods/:schemeKey/:period/close` 的响应同样带 `reportId`。

- [ ] **Step 1: 写迁移**

```sql
-- 003_goal_period_report.sql — 期 ↔ 报表实例绑定（2026-12-04）
--
-- 目标报表由 goal-period-report.mjs 生成；把实例 id 存在期上，控制台直接深链，
-- 不再按标题解析（标题可被改，且 /reports 会返回全量 spec）。
-- 幂等：add column if not exists（迁移会被重复执行）。
alter table goals.goal_period
  add column if not exists report_id text;
```

- [ ] **Step 2: 写失败的迁移测试**

在 `modules/goals/migrations.test.ts` 的「schema / 两表 / 稳定视图建成」后追加：

```ts
  it('goal_period.report_id 列存在（003）', async () => {
    await applyMigrations(pool)
    const r = await pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'goals' and table_name = 'goal_period' and column_name = 'report_id'`,
    )
    expect(r.rows.map((x) => x.column_name)).toEqual(['report_id'])
  })
```

- [ ] **Step 3: 跑测试确认失败**

Run: `pnpm --filter goals exec vitest run migrations.test.ts`
Expected: FAIL（列不存在）。

- [ ] **Step 4: 改 routes.ts**

`PeriodDbRow` 增加 `report_id: string | null`；`periodJson` 增加 `reportId: row.report_id`。
三处 SQL 的列清单都补 `report_id`：

```ts
interface PeriodDbRow {
  org: string
  scheme_key: string
  period: string
  round_id: string | null
  report_id: string | null
  state: 'open' | 'closed'
  closed_at: Date | null
  created_at: Date
}

const periodJson = (row: PeriodDbRow) => ({
  org: row.org,
  schemeKey: row.scheme_key,
  period: row.period,
  roundId: row.round_id,
  reportId: row.report_id,
  state: row.state,
  closedAt: row.closed_at?.toISOString() ?? null,
  createdAt: row.created_at.toISOString(),
})
```

把 `GET /periods`、`POST /periods` 的 `returning`、`POST .../close` 的 `returning` 与 `GET /periods` 的 select 列表都改为包含 `report_id`（顺序：`round_id, report_id, state, closed_at, created_at`）。

- [ ] **Step 5: 写 routes 测试（reportId 透传）**

新建 `modules/goals/routes.test.ts`：

```ts
import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { createGoalsRouter } from './routes'

function appWith(pool: unknown, scopes = ['goals:view', 'goals:manage']) {
  const app = new Hono()
  app.use('*', async (c, next) => {
    c.set('identity', {
      orgId: 'acme', userId: 'u1', scopes,
      hasScope: (code: string) => scopes.includes(code),
    } as never)
    await next()
  })
  app.route('/api/modules/goals', createGoalsRouter({ pool: pool as never }))
  return app
}

describe('GET /periods', () => {
  it('返回 reportId（null = 报表未生成）', async () => {
    const row = {
      org: 'acme', scheme_key: 'monthly_store_sale', period: '2026-12',
      round_id: null, report_id: 'rep-1', state: 'open', closed_at: null,
      created_at: new Date('2026-12-01T00:00:00Z'),
    }
    const pool = {
      query: async (sql: string) => {
        if (!sql.includes('from goals.goal_period')) throw new Error('unexpected sql: ' + sql)
        return { rows: [row] }
      },
    }
    const res = await appWith(pool).request('/api/modules/goals/periods')
    expect(res.status).toBe(200)
    const body = await res.json() as { periods: Array<{ reportId: string | null; schemeKey: string }> }
    expect(body.periods[0]).toMatchObject({ schemeKey: 'monthly_store_sale', reportId: 'rep-1' })
  })
})
```

- [ ] **Step 6: 跑测试确认通过**

Run: `pnpm --filter goals exec vitest run migrations.test.ts routes.test.ts`
Expected: PASS（迁移测试需要 `DATABASE_URL`；没有时该文件整体 skip，routes 测试始终跑）。

- [ ] **Step 7: 提交**

```bash
git add modules/goals/migrations/003_goal_period_report.sql modules/goals/routes.ts modules/goals/migrations.test.ts modules/goals/routes.test.ts
git commit -m "feat(goals): goal_period 存 report_id，/periods 返回 reportId"
```

---

### Task 2: 生成器回写 `report_id`

**Files:**
- Modify: `scripts/goal-period-report.mjs`
- Test: `scripts/goal-period-report.test.mjs`

**Interfaces:**
- Produces: `export async function linkPeriodReport(pool, org, schemeKey, period, reportId): Promise<void>`。
- `ensurePeriodReport` 在「已发布跳过」「发布成功」两条路径都调用它；dry-run 不写。

- [ ] **Step 1: 写失败测试**

在 `scripts/goal-period-report.test.mjs` 追加：

```ts
import { ensurePeriodReport, linkPeriodReport } from './goal-period-report.mjs'

describe('report_id 回写', () => {
  it('linkPeriodReport 按 (org, scheme_key, period) 更新 report_id', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        calls.push({ sql, params })
        return { rowCount: 1, rows: [] }
      },
    }
    await linkPeriodReport(pool, 'acme', 'monthly_store_sale', '2026-12', 'rep-1')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.sql).toContain('update goals.goal_period set report_id')
    expect(calls[0]!.params).toEqual(['acme', 'monthly_store_sale', '2026-12', 'rep-1'])
  })

  it('已发布跳过路径也回填（旧期第一次跑就补上）', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = []
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('select id, published_version_id')) {
          return { rows: [{ id: 'rep-1', published_version_id: 'v1' }] }
        }
        calls.push({ sql, params })
        return { rowCount: 1, rows: [] }
      },
    }
    const r = await ensurePeriodReport(
      pool, { org: 'acme', key: 'monthly_store_sale', label: '门店月度销售目标', actuals: { sale: 'lemeng:retail:sales' } },
      '2026-12', { apply: true, sources: new Set() },
    )
    expect(r.status).toBe('skipped-exists-published')
    expect(calls.some((c) => c.sql.includes('set report_id') && c.params[3] === 'rep-1')).toBe(true)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm exec vitest run scripts/goal-period-report.test.mjs`
Expected: FAIL（`linkPeriodReport` 未导出）。

- [ ] **Step 3: 实现回写**

在 `scripts/goal-period-report.mjs` 增加：

```js
/**
 * 把报表实例 id 写回目标期（控制面字段；报表本体仍在 data）。
 * 幂等：同一期重复跑写同一个 id。
 * @param {any} pool
 * @param {string} org
 * @param {string} schemeKey
 * @param {string} period
 * @param {string} reportId
 */
export async function linkPeriodReport(pool, org, schemeKey, period, reportId) {
  await pool.query(
    `update goals.goal_period set report_id = $4
      where org = $1 and scheme_key = $2 and period = $3`,
    [org, schemeKey, period, reportId],
  )
}
```

`ensurePeriodReport` 里：

```js
  if (existing?.published_version_id != null && !republish) {
    if (apply) await linkPeriodReport(pool, scheme.org, scheme.key, period, existing.id)
    return { title, status: 'skipped-exists-published', id: existing.id }
  }
```

发布成功分支改为：

```js
  const out = await publishVersion(
    pool, scheme.org, id, row.version, PUBLISHER,
    `目标期报表自动生成（${period}）`, sources ?? new Set(),
  )
  if (out.ok) await linkPeriodReport(pool, scheme.org, scheme.key, period, id)
  return { title, status: out.ok ? 'published' : `publish-failed:${out.reason}`, id, ...(out.ok ? {} : { detail: 'detail' in out ? out.detail : undefined }) }
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm exec vitest run scripts/goal-period-report.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add scripts/goal-period-report.mjs scripts/goal-period-report.test.mjs
git commit -m "feat(goals): 目标期报表生成后回写 report_id"
```

---

### Task 3: goals console 页面与菜单

**Files:**
- Modify: `modules/goals/package.json`（antd / react / react-dom / react-router-dom / dayjs + 测试依赖）
- Modify: `modules/goals/vitest.config.ts`（esbuild jsx automatic）
- Create: `modules/goals/console/api.ts`
- Create: `modules/goals/console/index.tsx`
- Create: `modules/goals/console/index.test.tsx`
- Modify: `modules/goals/manifest.yaml`（`frontend.console`）
- Modify: `modules/goals/module.test.ts`（manifest 断言）
- Regenerate: `apps/web/src/console-registry.gen.ts`

**Interfaces:**
- Consumes: `GET /schemes` → `{schemes: GoalScheme[]}`；`GET /periods` → `{periods: GoalPeriod[]}`；`POST /periods` body `{schemeKey, period}`。
- Produces: 控制台路由 `/console/goals`。

- [ ] **Step 1: 补依赖并安装**

`modules/goals/package.json` 的 `dependencies` 增加：

```json
    "antd": "^6.6.3",
    "dayjs": "1.11.23",
    "react": "^19.3.0",
    "react-dom": "^19.3.0",
    "react-router-dom": "^6.30.6",
```

`devDependencies` 增加：

```json
    "@testing-library/jest-dom": "^6.10.0",
    "@testing-library/react": "^16.3.3",
    "@types/react": "^19.2.18",
    "happy-dom": "^20.14.0",
```

然后运行 `pnpm install` 更新 lockfile。

- [ ] **Step 2: vitest 配置支持 tsx**

`modules/goals/vitest.config.ts`：

```ts
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // console 测试用 tsx；后端测试仍跑 node 环境（console 测试文件用 docblock 切 happy-dom）
  esbuild: { jsx: 'automatic' },
  test: { environment: 'node' },
})
```

- [ ] **Step 3: 写 console API 薄层**

`modules/goals/console/api.ts`：

```ts
import { platformFetch } from '@platform/sdk/web'

const BASE = '/api/modules/goals'

export interface GoalScheme {
  key: string
  label: string
  version: number
  status: 'draft' | 'published' | 'retired'
  dimensions: string[]
  targetSource: { formDef: string; valueFields: Record<string, string> }
  actuals: Record<string, string>
  updatedAt: string
}

export interface GoalPeriod {
  schemeKey: string
  period: string
  reportId: string | null
  state: 'open' | 'closed'
  closedAt: string | null
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code)
    this.name = 'ApiError'
  }
}

async function toApiError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null
  return new ApiError(res.status, typeof body?.error === 'string' ? body.error : `HTTP_${res.status}`)
}

export async function apiGet<T>(path: string): Promise<T> {
  const res = await platformFetch(BASE + path)
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as T
}

export async function apiSend<T>(path: string, method: 'POST', body?: unknown): Promise<T> {
  const res = await platformFetch(BASE + path, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as T
}

const MESSAGES: Record<string, string> = {
  PERIOD_EXISTS: '该方案这个月已经开过了',
  PERIOD_INVALID: '期格式不对，应为 YYYY-MM',
  SCHEME_NOT_FOUND: '目标方案不存在',
  SCHEME_NOT_PUBLISHED: '目标方案还没发布，不能开期',
}

export function messageOf(e: unknown): string {
  if (e instanceof ApiError) return MESSAGES[e.code] ?? `保存失败（${e.code}）`
  return '网络异常，请稍后重试'
}
```

- [ ] **Step 4: 写页面组件**

`modules/goals/console/index.tsx`：

```tsx
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert, Button, Card, DatePicker, Form, Modal, Select, Space, Spin, Table, Tag, Tooltip, Typography, message,
} from 'antd'
import dayjs, { type Dayjs } from 'dayjs'
import { Link, useOutletContext } from 'react-router-dom'
import { apiGet, apiSend, messageOf, type GoalPeriod, type GoalScheme } from './api'

interface ConsoleContext { session: { scopes: string[] } }

const DIM_LABELS: Record<string, string> = { branch_num: '门店', system_book: '账套' }
const dimsLabel = (dims: string[]): string => dims.map((d) => DIM_LABELS[d] ?? d).join(' / ')

const STATUS: Record<GoalScheme['status'], { text: string; color: string }> = {
  draft: { text: '草稿', color: 'default' },
  published: { text: '已发布', color: 'green' },
  retired: { text: '已退役', color: 'default' },
}

export default function GoalsConsolePage() {
  const { session } = useOutletContext<ConsoleContext>()
  const canManage = session.scopes.includes('goals:manage')
  const canViewForm = session.scopes.includes('forms:view')
  const canViewReport = session.scopes.includes('data:query')

  const [schemes, setSchemes] = useState<GoalScheme[] | null>(null)
  const [periods, setPeriods] = useState<GoalPeriod[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [created, setCreated] = useState<{ schemeKey: string; period: string } | null>(null)
  const [open, setOpen] = useState(false)
  const [schemeKey, setSchemeKey] = useState<string | undefined>()
  const [month, setMonth] = useState<Dayjs>(() => dayjs().add(1, 'month'))
  const [submitting, setSubmitting] = useState(false)

  const published = useMemo(() => (schemes ?? []).filter((s) => s.status === 'published'), [schemes])
  const byKey = useMemo(() => new Map((schemes ?? []).map((s) => [s.key, s])), [schemes])

  const load = useCallback(async () => {
    setError(null)
    try {
      const [s, p] = await Promise.all([
        apiGet<{ schemes: GoalScheme[] }>('/schemes'),
        apiGet<{ periods: GoalPeriod[] }>('/periods'),
      ])
      setSchemes(s.schemes)
      setPeriods(p.periods)
    } catch (e) {
      setError(messageOf(e))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const openCreate = (): void => {
    setSchemeKey(published[0]?.key)
    setMonth(dayjs().add(1, 'month'))
    setOpen(true)
  }

  const submit = async (): Promise<void> => {
    if (schemeKey === undefined) return
    setSubmitting(true)
    try {
      const period = month.format('YYYY-MM')
      await apiSend('/periods', 'POST', { schemeKey, period })
      setOpen(false)
      await load()
      setCreated({ schemeKey, period })
      message.success('已新建目标期')
    } catch (e) {
      message.error(messageOf(e))
    } finally {
      setSubmitting(false)
    }
  }

  if (error !== null && schemes === null) {
    return <Alert type="error" showIcon message="目标数据加载失败" description={error}
      action={<Button size="small" onClick={() => void load()}>重试</Button>} />
  }
  if (schemes === null || periods === null) return <Spin style={{ display: 'block', padding: 64 }} />

  const schemeColumns = [
    { title: '名称', dataIndex: 'label' },
    { title: '维度', render: (_: unknown, r: GoalScheme) => dimsLabel(r.dimensions) },
    { title: '目标来源', render: (_: unknown, r: GoalScheme) => r.targetSource.formDef },
    { title: '实际指标', render: (_: unknown, r: GoalScheme) => Object.keys(r.actuals).join('、') || '—' },
    { title: '状态', render: (_: unknown, r: GoalScheme) => <Tag color={STATUS[r.status].color}>{STATUS[r.status].text}</Tag> },
    { title: '更新时间', render: (_: unknown, r: GoalScheme) => r.updatedAt.slice(0, 10) },
  ]

  const periodColumns = [
    { title: '方案', render: (_: unknown, r: GoalPeriod) => byKey.get(r.schemeKey)?.label ?? r.schemeKey },
    { title: '期', dataIndex: 'period' },
    { title: '状态', render: (_: unknown, r: GoalPeriod) => (r.state === 'open' ? '进行中' : '已结束') },
    {
      title: '操作',
      width: 190,
      render: (_: unknown, r: GoalPeriod) => {
        const scheme = byKey.get(r.schemeKey)
        const formDef = scheme?.targetSource.formDef
        return (
          <Space size={4}>
            {formDef === undefined || !canViewForm ? (
              <Tooltip title={canViewForm ? '方案未绑定表单' : '没有表单查看权限'}>
                <Button type="link" size="small" disabled>填报</Button>
              </Tooltip>
            ) : (
              <Link to={`/console/forms/fill/${encodeURIComponent(formDef)}`}>填报</Link>
            )}
            {r.reportId === null ? (
              <Tooltip title="报表由每天 01:50 的任务生成">
                <Button type="link" size="small" disabled>报表未生成</Button>
              </Tooltip>
            ) : !canViewReport ? (
              <Tooltip title="没有报表查看权限">
                <Button type="link" size="small" disabled>查看报表</Button>
              </Tooltip>
            ) : (
              <Button type="link" size="small" href={`/r/${r.reportId}`} target="_blank" rel="noreferrer">查看报表</Button>
            )}
          </Space>
        )
      },
    },
  ]

  const createdScheme = created === null ? undefined : byKey.get(created.schemeKey)

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {created !== null && createdScheme !== undefined && canViewForm && (
        <Alert
          type="success" showIcon closable onClose={() => setCreated(null)}
          message={`${created.period} 期已开。开期只是登记周期，目标值需要去表单填报。`}
          action={<Link to={`/console/forms/fill/${encodeURIComponent(createdScheme.targetSource.formDef)}`}>去填报</Link>}
        />
      )}
      <Card size="small" title="目标方案">
        <Table<GoalScheme>
          size="small" rowKey="key" pagination={false}
          dataSource={schemes} columns={schemeColumns}
          locale={{ emptyText: '还没有目标方案。目标方案由平台接入，新方案需要走平台扩展。' }}
        />
      </Card>
      <Card
        size="small" title="目标期"
        extra={canManage && <Button type="primary" disabled={published.length === 0} onClick={openCreate}>新建期</Button>}
      >
        <Table<GoalPeriod>
          size="small" rowKey={(r) => `${r.schemeKey}/${r.period}`}
          pagination={false} scroll={{ x: 640 }}
          dataSource={periods} columns={periodColumns}
          locale={{ emptyText: '还没有目标期。点右上角「新建期」开第一个月。' }}
        />
      </Card>
      <Modal
        title="新建期" open={open} onCancel={() => setOpen(false)} onOk={() => void submit()}
        confirmLoading={submitting} okText="确定" cancelText="取消"
      >
        <Form layout="vertical">
          <Form.Item label="方案" required>
            <Select
              value={schemeKey} onChange={setSchemeKey}
              options={published.map((s) => ({ value: s.key, label: s.label }))}
              placeholder="选择一个已发布的方案"
            />
          </Form.Item>
          <Form.Item label="期" required>
            <DatePicker
              picker="month" value={month} allowClear={false}
              onChange={(v) => { if (v !== null) setMonth(v) }}
            />
          </Form.Item>
          {month.isBefore(dayjs(), 'month') && (
            <Alert type="info" showIcon message="将补开历史期，不会自动补目标值。" style={{ marginBottom: 12 }} />
          )}
          <Typography.Text type="secondary">开期只是登记周期；目标值要去表单填报。</Typography.Text>
        </Form>
      </Modal>
    </Space>
  )
}
```

- [ ] **Step 5: 写页面测试**

`modules/goals/console/index.test.tsx`（首行 docblock 切环境）：

```tsx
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
  dimensions: ['branch_num'], targetSource: { formDef: 'goal-monthly-store', valueFields: { sale: 'target_sale' } },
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
    expect(screen.getByRole('link', { name: '填报' })).toHaveAttribute('href', '/console/forms/fill/goal-monthly-store')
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
    fireEvent.click(await screen.findByRole('button', { name: '确定' }))
    await waitFor(() => expect(posted).toEqual({ schemeKey: 'monthly_store_sale', period: expect.stringMatching(/^\d{4}-\d{2}$/) }))
    expect(await screen.findByText(/开期只是登记周期/)).toBeInTheDocument()
  })
})
```

- [ ] **Step 6: 跑测试确认通过**

Run: `pnpm --filter goals exec vitest run console/index.test.tsx`
Expected: PASS（若导航链接按 role 查不到，改用 `getByText('填报')` 后查 closest('a') 的 href——antd `Link` 渲染为 `<a>`）。

- [ ] **Step 7: manifest 声明菜单**

`modules/goals/manifest.yaml` 末尾追加：

```yaml
frontend:
  console:
    - { path: /console/goals, title: 目标, description: 看目标方案与各期状态；新建期后去填报表单。目标报表在数据分析 → 报表。, icon: DashboardOutlined, scope: goals:view, entry: ./console/index.tsx }
```

- [ ] **Step 8: manifest 测试补断言**

`modules/goals/module.test.ts` 追加：

```ts
  it('console 菜单：/console/goals，入口 goals:view', () => {
    const entry = mod.manifest.frontend?.console?.[0]
    expect(entry).toMatchObject({ path: '/console/goals', title: '目标', scope: 'goals:view' })
  })
```

- [ ] **Step 9: 重新生成 registry**

Run: `node scripts/gen-console-registry.mjs`
Expected: `gen-console-registry: … 项`，且 `apps/web/src/console-registry.gen.ts` 出现 `/console/goals`。

- [ ] **Step 10: 全量相关测试**

Run:
```bash
pnpm --filter goals test
pnpm --filter goals typecheck
pnpm run typecheck:scripts
pnpm --filter @platform/web exec vitest run src/console-registry.gen.test.ts
```
Expected: 全绿。

- [ ] **Step 11: 提交**

```bash
git add modules/goals/package.json modules/goals/vitest.config.ts modules/goals/console modules/goals/manifest.yaml modules/goals/module.test.ts apps/web/src/console-registry.gen.ts pnpm-lock.yaml
git commit -m "feat(goals): 目标 console（方案/期列表 + 新建期）"
```

---

### Task 4: 真机验收

**Files:** 无代码改动；验收记录追加到 `docs/superpowers/specs/2026-12-04-goals-console-design.md` 或独立 notes。

- [ ] **Step 1: 合并部署**

合并 PR；等待 main CI 的 `deploy` job 成功；确认 openship 部署 commit = merge commit。

- [ ] **Step 2: 授权**

在 Casdoor 给验收账号的角色授予 `goals:view`（看页）与 `goals:manage`（新建期）；不要用管理员凭据代替业务账号验收。

- [ ] **Step 3: 页面验收**

- 左侧菜单出现「目标」，打开不 404/403；
- 方案表出现两条已发布方案；
- 期表显示 `reportId` 对应的「查看报表」可打开 `/r/<id>`；
- 新建一个测试期（如 2027-01）→ 列表刷新 → 成功提示 →「去填报」可达；
- 重复提交同一期 ⇒ 显示「该方案这个月已经开过了」；
- 无 `data:query` 的账号看到「查看报表」禁用而非消失。

- [ ] **Step 4: 清理测试数据**

删除验收用的测试期（`delete from goals.goal_period where ...`，写清 org/scheme/period；只删自己造的行）。

---

## Self-Review

- **Spec coverage：** 方案表/期表（Task 3）、新建期（Task 3）、reportId 绑定（Task 1+2）、权限与链接三态（Task 3）、移动端（Task 3 `scroll.x`）、上线清单（Task 4）均有任务。
- **Placeholder scan：** 无 TBD/TODO；每个代码步骤有实际内容。
- **Type consistency：** `GoalPeriod.reportId`、`linkPeriodReport(pool, org, schemeKey, period, reportId)`、`periodJson.reportId` 三处命名一致。
