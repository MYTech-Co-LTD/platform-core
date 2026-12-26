import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreCryptoRandomUuid, UUID_V4_RE, withoutCryptoRandomUuid } from '@/test-utils/old-webview'
import { uploadFile, uploadImage } from './wuji-upload'

const calls: Array<{ url: string; init?: RequestInit }> = []
const origFetch = globalThis.fetch
const origXhr = globalThis.XMLHttpRequest

type ProgressHandler = ((event: ProgressEvent) => void) | null

/**
 * 直传现在走 XHR（#3338，为了真实 upload.onprogress）：测试替身记下 open/setRequestHeader/send，
 * 默认 send 后自动 200；进度用例把 autoStatus 置 null 手动 emitProgress/respond。
 */
class FakeXHR {
  static instances: FakeXHR[] = []
  static autoStatus: number | null = 200
  static autoError: 'network' | 'abort' | 'timeout' | null = null

  method = ''
  url = ''
  headers: Record<string, string> = {}
  body: unknown = null
  status = 0
  upload: { onprogress: ProgressHandler } = { onprogress: null }
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null
  ontimeout: (() => void) | null = null

  open(method: string, url: string): void {
    this.method = method
    this.url = url
  }

  setRequestHeader(key: string, value: string): void {
    this.headers[key] = value
  }

  send(body: unknown): void {
    this.body = body
    FakeXHR.instances.push(this)
    const err = FakeXHR.autoError
    const status = FakeXHR.autoStatus
    if (err) queueMicrotask(() => this.fail(err))
    else if (status !== null) queueMicrotask(() => this.respond(status))
  }

  emitProgress(loaded: number, total: number): void {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total } as ProgressEvent)
  }

  respond(status: number): void {
    this.status = status
    this.onload?.()
  }

  fail(kind: 'network' | 'abort' | 'timeout'): void {
    if (kind === 'network') this.onerror?.()
    else if (kind === 'abort') this.onabort?.()
    else this.ontimeout?.()
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  calls.length = 0
  FakeXHR.instances = []
  FakeXHR.autoStatus = 200
  FakeXHR.autoError = null
  ;(globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXHR
  sessionStorage.clear()
  globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    if (url.startsWith('/api/modules/aftersales/guest/attachments')) {
      return json(201, { id: 42, objectKey: 'org/ref/a.jpg', uploadUrl: 'https://zos.test/put?a=1', expiresIn: 600 })
    }
    return new Response(null, { status: 200 })
  }) as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = origFetch
  globalThis.XMLHttpRequest = origXhr
  restoreCryptoRandomUuid()
})

describe('shims/wuji-upload', () => {
  it('uploadImage：先拿预签名，再用 XHR PUT 直传字节，回 {id, objectKey}', async () => {
    const file = new File([new Uint8Array([1, 2, 3])], 'a.jpg', { type: 'image/jpeg' })
    const r = await uploadImage(file, 'after-sales/temp/2026/09/16/temp_1_abcdef.jpg')
    expect(r).toEqual({ id: 42, objectKey: 'org/ref/a.jpg' })

    // ① 预签名请求：带 content-type 与**会话级幂等键**（附件挂在工单幂等键下，spec §2.3）
    const presign = JSON.parse(String(calls[0]!.init?.body))
    expect(calls[0]!.url).toBe('/api/modules/aftersales/guest/attachments')
    expect(presign.contentType).toBe('image/jpeg')
    expect(presign.sizeBytes).toBe(3)
    expect(presign.clientRequestId).toBe(sessionStorage.getItem('aftersales.clientRequestId'))

    // ② 直传：PUT 到预签名 URL，字节不过平台
    const xhr = FakeXHR.instances[0]!
    expect(xhr.method).toBe('PUT')
    expect(xhr.url).toBe('https://zos.test/put?a=1')
    expect(xhr.headers).toEqual({ 'Content-Type': 'image/jpeg' })
    expect(xhr.body).toBe(file)
  })

  it('uploadFile：非图片走同一路（白名单在服务端，客户端不重复判）', async () => {
    const file = new File([new Uint8Array([1])], 'v.mp4', { type: 'video/mp4' })
    await uploadFile(file, 'p')
    expect(JSON.parse(String(calls[0]!.init?.body)).contentType).toBe('video/mp4')
  })

  it('Excel 空 MIME / octet-stream ⇒ 预签名与直传都按扩展名补 Office MIME', async () => {
    const empty = new File([new Uint8Array([1])], '对账单.xlsx', { type: '' })
    await uploadFile(empty, 'p')
    expect(JSON.parse(String(calls[0]!.init?.body)).contentType)
      .toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect(FakeXHR.instances[0]!.headers).toEqual({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })

    calls.length = 0
    FakeXHR.instances = []
    const octet = new File([new Uint8Array([1])], 'old.xls', { type: 'application/octet-stream' })
    await uploadFile(octet, 'p')
    expect(JSON.parse(String(calls[0]!.init?.body)).contentType).toBe('application/vnd.ms-excel')
  })

  it('直传进度来自 xhr.upload.onprogress（真实字节进度）', async () => {
    FakeXHR.autoStatus = null
    const seen: number[] = []
    const p = uploadImage(new File([new Uint8Array([1])], 'v.mp4', { type: 'video/mp4' }), 'p', (n) => seen.push(n))
    await vi.waitFor(() => expect(FakeXHR.instances).toHaveLength(1))
    const xhr = FakeXHR.instances[0]!
    xhr.emitProgress(25, 100)
    xhr.emitProgress(80, 100)
    xhr.emitProgress(100, 100)
    xhr.respond(200)
    await p
    expect(seen).toEqual([25, 80, 100])
  })

  it('ZOS 未配置（503）⇒ 上抛，让页面能提示而不是留一张传不上去的工单', async () => {
    globalThis.fetch = vi.fn(async () => json(503, { error: 'ZOS_NOT_CONFIGURED' })) as unknown as typeof fetch
    await expect(uploadImage(new File([], 'a.jpg', { type: 'image/jpeg' }), 'p')).rejects.toMatchObject({
      code: 'ZOS_NOT_CONFIGURED',
    })
  })

  it('预签名成功但直传失败（403）⇒ 上抛 UPLOAD_403（不返回一个「看起来成了」的 id）', async () => {
    FakeXHR.autoStatus = 403
    await expect(uploadImage(new File([], 'a.jpg', { type: 'image/jpeg' }), 'p')).rejects.toMatchObject({
      status: 403,
      code: 'UPLOAD_403',
    })
  })

  it.each([
    ['network', 'UPLOAD_NETWORK'],
    ['abort', 'UPLOAD_ABORTED'],
    ['timeout', 'UPLOAD_TIMEOUT'],
  ] as const)('直传 %s ⇒ 抛出可区分的错误码 %s', async (kind, code) => {
    FakeXHR.autoError = kind
    await expect(uploadImage(new File([], 'a.jpg', { type: 'image/jpeg' }), 'p')).rejects.toThrow(code)
  })

  // #3319：2026-12-19 生产上 iOS 15.2.1 的微信里选图即报「上传失败」，而这里**一条预签名请求都没发出去**
  // ——造幂等键的 `crypto.randomUUID` 在 Safari 15.4 才有。钉住「没有它请求照发」。
  it('没有 crypto.randomUUID（iOS < 15.4 的微信）⇒ 预签名与直传照发，幂等键是兜底出来的 v4', async () => {
    withoutCryptoRandomUuid()
    const r = await uploadImage(new File([new Uint8Array([1])], 'a.jpg', { type: 'image/jpeg' }), 'p')
    expect(r).toEqual({ id: 42, objectKey: 'org/ref/a.jpg' })
    expect(calls.map((c) => c.init?.method)).toEqual(['POST'])
    expect(FakeXHR.instances.map((x) => x.method)).toEqual(['PUT'])
    const presign = JSON.parse(String(calls[0]!.init?.body))
    expect(presign.clientRequestId).toMatch(UUID_V4_RE)
    expect(presign.clientRequestId).toBe(sessionStorage.getItem('aftersales.clientRequestId'))
  })
})
