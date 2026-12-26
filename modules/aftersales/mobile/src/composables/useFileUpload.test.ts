import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreCryptoRandomUuid, UUID_V4_RE, withoutCryptoRandomUuid } from '@/test-utils/old-webview'
import { uploadFile, uploadImage } from '@/shims/wuji-upload'
import { useFileUpload } from './useFileUpload'

vi.mock('@/shims/wuji-upload', () => ({ uploadImage: vi.fn(), uploadFile: vi.fn() }))
vi.mock('@wujibase/wuji', () => ({ Message: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() } }))

const up = vi.mocked(uploadImage)
const upFile = vi.mocked(uploadFile)

// ⚠️ 构造方式与计划稿不同：`useFileUpload` 的**源侧签名就是无参**（它自建 `attachments` ref，
// 由 `useAfterSalesWorkOrder` 转出去给页面）——计划稿里那个 `useFileUpload({attachments})` 的写法
// 与实读不符，按计划的注记改**测试的构造方式**，不动 composable 的对外签名。
const mount = () => useFileUpload()
const list = (f: ReturnType<typeof useFileUpload>) => (f.attachments as { value: any[] }).value

type UploadResult = Awaited<ReturnType<typeof uploadImage>>
const file = (name: string) => new File([new Uint8Array([1])], name, { type: 'image/jpeg' })

/**
 * 可控的 in-flight 上传：**不 await** 就停在「上传中」，由测试决定何时成功。
 * F1 的两个场景都要求「上传还没回来时删掉列表里的行」，靠 `mockResolvedValue` 做不出来。
 */
const deferredUpload = () => {
  let resolve!: (v: UploadResult) => void
  const promise = new Promise<UploadResult>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

beforeEach(() => {
  up.mockReset().mockResolvedValue({ id: 42, objectKey: 'k' })
  upFile.mockReset().mockResolvedValue({ id: 43, objectKey: 'k' })
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:local-preview')
  globalThis.URL.revokeObjectURL = vi.fn()
})

describe('useFileUpload', () => {
  it('成功后：previewUrl 是本地 blob、attachmentId 是服务端给的 id', async () => {
    const f = mount()
    await f.addAttachment(new File([new Uint8Array([1])], 'a.jpg', { type: 'image/jpeg' }))
    const a = list(f)[0]
    expect(a).toMatchObject({ type: 'image', previewUrl: 'blob:local-preview', attachmentId: 42, uploadStatus: 'completed' })
    // 成功后**不能** revoke：本地 blob 是域侧唯一的预览源（源侧才 revoke，它的 url 是远端地址）
    expect(globalThis.URL.revokeObjectURL).not.toHaveBeenCalled()
  })

  it('Excel（安卓常给空 MIME）：占位与完成态都是 file，不会跑进图片/视频区', async () => {
    const d = deferredUpload()
    upFile.mockReturnValue(d.promise)
    const f = mount()
    const p = f.addAttachment(new File([new Uint8Array([1])], '对账单.xlsx', { type: '' }))
    // 上传中的占位就必须在文件区（此前默认 video ⇒ 失败后留在图片区）
    expect(list(f)[0].type).toBe('file')
    d.resolve({ id: 43, objectKey: 'k' })
    await p
    expect(list(f)[0]).toMatchObject({ type: 'file', uploadStatus: 'completed' })
  })

  it('失败：标记 failed 且上抛（不留下一个「看起来成了」的附件）', async () => {
    up.mockRejectedValue(new Error('boom'))
    const f = mount()
    await expect(f.addAttachment(new File([], 'a.jpg', { type: 'image/jpeg' }))).rejects.toThrow('boom')
    expect(list(f)[0].uploadStatus).toBe('failed')
  })

  it('进度来自真实上传回调（#3338）：不自己涨到 95%；字节 100% 但未 resolve 仍停在 99/uploading', async () => {
    let emit: ((percent: number) => void) | undefined
    const d = deferredUpload()
    upFile.mockImplementation((_file, _path, onProgress) => {
      emit = onProgress
      return d.promise
    })
    const f = mount()
    const pending = f.addAttachment(new File([new Uint8Array([1])], 'v.mp4', { type: 'video/mp4' }))
    await vi.waitFor(() => expect(emit).toBeTypeOf('function'))
    expect(list(f)[0]).toMatchObject({ uploadStatus: 'uploading', uploadProgress: 0 })

    emit!(37)
    // 旧实现是 200ms 定时器自动往 95 涨；等 350ms 仍应停在回调给的 37
    await new Promise((r) => setTimeout(r, 350))
    expect(list(f)[0].uploadProgress).toBe(37)

    // XHR 报字节 100% 不代表 ZOS 已收下：Promise 还没 resolve，不能标 completed/100
    emit!(100)
    expect(list(f)[0]).toMatchObject({ uploadStatus: 'uploading', uploadProgress: 99 })

    d.resolve({ id: 43, objectKey: 'k' })
    await pending
    expect(list(f)[0]).toMatchObject({ uploadStatus: 'completed', uploadProgress: 100 })
  })

  it('removeAttachment：同时 revoke 本地预览 URL（源侧没有这一步，因为它的 url 是远端地址）', async () => {
    const f = mount()
    await f.addAttachment(new File([new Uint8Array([1])], 'a.jpg', { type: 'image/jpeg' }))
    f.removeAttachment(0)
    expect(list(f)).toEqual([])
    expect(globalThis.URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-preview')
  })

  // ── F1 回归（独立评审）：回写**不能依赖下标** ────────────────────────────────────
  // 页面的删除按钮在上传中**可点**（afterSalesWorkOrderSubmit.vue 的删除按钮无 v-if），
  // 而 `removeAttachment` 会 splice ⇒ 上传前记下的下标当场失效。两条各钉一个症状。

  it('F1-A：删掉正在上传的那条 ⇒ 上传成功后它**不复活**（找不到就丢弃结果）', async () => {
    const f = mount()
    const d = deferredUpload()
    up.mockReturnValue(d.promise)

    const pending = f.addAttachment(file('a.jpg'))
    expect(list(f)).toHaveLength(1)

    f.removeAttachment(0)
    expect(list(f)).toEqual([])

    // 解析值 = `UploadResult`（`{ id, objectKey }`）；`uploadUrl`/`expiresIn` 是 shim 内部
    // 预签名响应的键，不在对外形状里（issue #68 Step 3 清掉的替身漂移）。
    d.resolve({ id: 42, objectKey: 'k' })
    await pending

    // 旧实现按下标回写 `attachments.value[0] = {...}` ⇒ 把删掉的那条**复活**成 completed，
    // 且它的 previewUrl 已被 revoke（缩略图是坏的），还会被计进提交。
    expect(list(f)).toEqual([])
  })

  it('F1-B：删掉**前面**的条目 ⇒ 无僵尸 uploading、无重复（回写落到同一个附件上）', async () => {
    const f = mount()
    await f.addAttachment(file('a.jpg')) // 第一条：已传完，占 0 号位

    const d = deferredUpload()
    up.mockReturnValue(d.promise)
    const pending = f.addAttachment(file('b.jpg')) // 第二条：上传中，占 1 号位
    expect(list(f).map((a) => a.name)).toEqual(['a.jpg', 'b.jpg'])

    f.removeAttachment(0) // 删掉前面的 ⇒ 数组左移，b 落到 0 号位
    d.resolve({ id: 43, objectKey: 'k2' })
    await pending

    const l = list(f)
    // 旧实现写回 `attachments.value[1]`：1 号位现在是**空位**，于是长出第二条 b
    // ——旧下标上那条永远是 uploading（僵尸），新下标上那条是 completed（重复）。
    expect(l.map((a) => a.name)).toEqual(['b.jpg'])
    expect(l[0].uploadStatus).toBe('completed')
    expect(l.filter((a) => a.uploadStatus === 'uploading')).toHaveLength(0)
  })

  it('clearAttachments：逐个 revoke（否则每次清空漏一批 blob）', async () => {
    const f = mount()
    await f.addAttachment(new File([new Uint8Array([1])], 'a.jpg', { type: 'image/jpeg' }))
    f.clearAttachments()
    expect(list(f)).toEqual([])
    expect(globalThis.URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-preview')
  })
})

// ── 旧 WebView 兼容（#3319）────────────────────────────────────────────────────
// 2026-12-19 生产：iPhone iOS 15.2.1 的微信里选图即报「上传失败」，服务端一条预签名请求都没收到。
// `crypto.randomUUID` 是 Safari 15.4 才有的，`addAttachment` 第一行就在它上面抛。上面「失败」
// 那条用例证明不了这件事（它红在上传函数被调之后），所以单独拿掉它再走一遍。
describe('useFileUpload · 没有 crypto.randomUUID 的旧 WebView（iOS < 15.4）', () => {
  afterEach(() => restoreCryptoRandomUuid())

  it('上传照常完成：上传函数被调、占位行变 completed、localId 是 v4', async () => {
    withoutCryptoRandomUuid()
    const f = mount()
    await f.addAttachment(file('a.jpg'))
    expect(up).toHaveBeenCalledTimes(1)
    expect(list(f)).toHaveLength(1)
    expect(list(f)[0]).toMatchObject({ attachmentId: 42, uploadStatus: 'completed', uploadProgress: 100 })
    expect(list(f)[0].localId).toMatch(UUID_V4_RE)
  })

  it('回写仍按 localId 定位：上传中删掉前面的行，完成态落到同一个附件上（兜底键不影响 F1）', async () => {
    withoutCryptoRandomUuid()
    const f = mount()
    await f.addAttachment(file('a.jpg'))

    const d = deferredUpload()
    up.mockReturnValue(d.promise)
    const pending = f.addAttachment(file('b.jpg'))
    f.removeAttachment(0)
    d.resolve({ id: 43, objectKey: 'k2' })
    await pending

    const l = list(f)
    expect(l.map((a) => a.name)).toEqual(['b.jpg'])
    expect(l[0]).toMatchObject({ uploadStatus: 'completed', attachmentId: 43 })
    expect(l[0].localId).toMatch(UUID_V4_RE)
  })
})
