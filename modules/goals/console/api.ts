// console/api.ts — goals 模块 console 的 HTTP 薄层。
//
// 纪律：HTTP 只走 platformFetch（它管会话 cookie 与 401 跳登录）；错误体 `{error}` 翻成可展示文案。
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
  if (e instanceof ApiError) return MESSAGES[e.code] ?? `操作失败（${e.code}）`
  return '网络异常，请稍后重试'
}
