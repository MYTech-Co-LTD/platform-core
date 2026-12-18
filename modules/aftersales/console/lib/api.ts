// console/lib/api.ts — 模块 console 页的 HTTP 薄封装。
//
// 只做两件事：拼模块 API 前缀、把非 2xx 的错误体（`{error}`，模块 API 约定）翻成可展示文案。
// 不做重试/缓存/全局状态——那些属于调用方或壳。
//
// 纪律：HTTP 只走 platformFetch（它管会话 cookie 与 401 跳登录），模块页不直接用 fetch。
import { platformFetch } from '@platform/sdk/web'

/** 模块 API 前缀（三同纪律：模块 id = DB schema = API 前缀） */
const BASE = '/api/modules/aftersales'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code)
    this.name = 'ApiError'
  }
}

async function toApiError(res: Response): Promise<ApiError> {
  // 体可能不是 JSON（反代 502 之类）——解析失败不能把状态码也吞掉
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null
  const code = typeof body?.error === 'string' ? body.error : `HTTP_${res.status}`
  return new ApiError(res.status, code)
}

export async function apiGet<T>(path: string): Promise<T> {
  const res = await platformFetch(BASE + path)
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as T
}

export async function apiSend<T>(
  path: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body?: unknown,
): Promise<T> {
  const res = await platformFetch(BASE + path, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  if (!res.ok) throw await toApiError(res)
  return (await res.json()) as T
}

/**
 * 下载二进制（导出 Excel）。文件名从 `Content-Disposition` 取：
 * 优先 RFC 5987 的 `filename*=UTF-8''…`（中文名），回落 ASCII 的 `filename="…"`。
 */
export async function apiBlob(path: string): Promise<{ blob: Blob; filename: string | null }> {
  const res = await platformFetch(BASE + path)
  if (!res.ok) throw await toApiError(res)
  const cd = res.headers.get('content-disposition') ?? ''
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1]
  const ascii = /filename="([^"]+)"/i.exec(cd)?.[1]
  return {
    blob: await res.blob(),
    filename: utf8 ? decodeURIComponent(utf8) : (ascii ?? null),
  }
}

/** 错误码 → 中文文案。只列端点真会回的；其余回落成码本身（排障时比一句笼统话更有用） */
const MESSAGES: Record<string, string> = {
  NOT_FOUND: '记录不存在（可能已被他人删除）',
  ALREADY_PROCESSED: '该工单已被他人处理，请刷新列表',
  INVALID_BODY: '提交内容不合法',
  INVALID_AMOUNT: '金额或比例不合法',
  INVALID_ID: 'ID 不合法',
  FORBIDDEN: '没有权限执行该操作',
  UNAUTHENTICATED: '登录已失效，请重新登录',
  // 身份绑定管理面（账户统一 Task 8）
  LINK_TARGET_MISSING: '目标账户不存在，请核对账户名后重试',
  IDENTITY_LINKS_UNAVAILABLE: '身份绑定服务未就绪，请联系管理员',
  // 2026-11-26 工单页对齐无极（#2884）
  INVALID_STATUS: '状态筛选不合法',
  INVALID_SOURCE: '类型筛选不合法',
  INVALID_ORDER_NO: '订单号不合法',
  INVALID_BRAND: '品牌筛选不合法',
  INVALID_DATE: '时间范围不合法',
  INVALID_RANGE: '导出范围不合法',
  INVALID_IDS: '选中的工单不合法（最多 100 条）',
  INVALID_COLUMNS: '导出字段不合法',
  EXPORT_TOO_LARGE: '导出数据超过 2 万行，请缩小筛选范围',
  STORAGE_UNRESOLVED: '附件存储配置解析失败，该单未删除',
  DELETE_FAILED: '删除失败，请重试',
}

export function messageOf(e: unknown): string {
  return e instanceof ApiError ? (MESSAGES[e.code] ?? e.code) : '网络异常，请重试'
}
