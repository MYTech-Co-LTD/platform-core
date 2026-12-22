// AttachmentPreview.test.tsx — 懒加载 + 单次缓存（2026-11-27）。
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../lib/api', () => ({
  ApiError: class ApiError extends Error {
    constructor(public status: number, public code: string) { super(code) }
  },
  apiGet: vi.fn(async () => ({ url: 'https://x/fresh.jpg' })),
  messageOf: (e: unknown) => (e instanceof Error ? e.message : '附件加载失败'),
}))

import { apiGet } from '../lib/api'
import { AttachmentPreview } from './AttachmentPreview'
import { __resetAttachmentCacheForTests } from './lib/attachment-cache'

// apiGet 是泛型函数，vi.mocked 对泛型函数的类型推断拿不到 mock 方法 ⇒ 显式按其运行时身份（vi.fn）用。
const apiGetMock = apiGet as unknown as ReturnType<typeof vi.fn>

const att = (id: number, contentType = 'image/jpeg') => ({
  id,
  objectKey: `k/${id}`,
  contentType,
  sizeBytes: 10,
  url: `https://x/${id}`,
})

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(new Blob(['x'], { type: 'image/jpeg' }), { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
  apiGetMock.mockReset().mockResolvedValue({ url: 'https://x/fresh.jpg' })
  Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => `blob:${Math.random()}`), configurable: true })
  Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true })
  __resetAttachmentCacheForTests()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  __resetAttachmentCacheForTests()
})

describe('AttachmentPreview', () => {
  it('未打开不加载；打开只加载当前；重复打开同一附件不再 fetch', async () => {
    const items = [att(1)]
    const { rerender } = render(<AttachmentPreview items={items} index={0} open={false} onClose={() => {}} />)
    expect(fetchMock).not.toHaveBeenCalled()

    rerender(<AttachmentPreview items={items} index={0} open onClose={() => {}} />)
    await waitFor(() => expect(screen.getByRole('img')).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(1)

    rerender(<AttachmentPreview items={items} index={0} open={false} onClose={() => {}} />)
    rerender(<AttachmentPreview items={items} index={0} open onClose={() => {}} />)
    await waitFor(() => expect(screen.getByRole('img')).toBeInTheDocument())
    // 缓存命中：第二次打开不重新下载
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('上一个/下一个各自只加载一次；返回已看过的附件走缓存', async () => {
    const items = [att(1), att(2)]
    render(<AttachmentPreview items={items} index={0} open onClose={() => {}} />)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: /下一个/ }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))

    fireEvent.click(screen.getByRole('button', { name: /上一个/ }))
    await waitFor(() => expect(screen.getByRole('img')).toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('视频不整段 fetch，只使用预签名 URL 交给 <video> 流式播放', async () => {
    const { } = render(
      <AttachmentPreview items={[att(3, 'video/mp4')]} index={0} open onClose={() => {}} />,
    )
    await waitFor(() => expect(document.querySelector('video')).toBeTruthy())
    expect(document.querySelector('video')?.getAttribute('src')).toBe('https://x/3')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('有 H.264 预览版时优先播 previewUrl（#3324）', async () => {
    const item = { ...att(5, 'video/mp4'), previewUrl: 'https://x/preview-5' }
    render(<AttachmentPreview items={[item]} index={0} open onClose={() => {}} />)
    await waitFor(() => expect(document.querySelector('video')).toBeTruthy())
    expect(document.querySelector('video')?.getAttribute('src')).toBe('https://x/preview-5')
  })

  it('重试刷新回来出现了预览版 ⇒ 换到 previewUrl 再试（打开时还没转码的窗口）', async () => {
    apiGetMock.mockResolvedValue({
      url: 'https://x/fresh-6',
      previewUrl: 'https://x/preview-6',
      downloadUrl: 'https://x/dl/6',
      contentType: 'video/mp4',
      videoCodec: 'hevc',
    })
    const { } = render(<AttachmentPreview items={[att(6, 'video/mp4')]} index={0} open onClose={() => {}} />)
    await waitFor(() => expect(document.querySelector('video')).toBeTruthy())
    expect(document.querySelector('video')?.getAttribute('src')).toBe('https://x/6')

    fireEvent.error(document.querySelector('video')!)
    await waitFor(() => expect(document.querySelector('video')?.getAttribute('src')).toBe('https://x/preview-6'))
  })

  it('视频重试后仍失败 ⇒ 明确提示 H.265/HEVC 并给下载入口（#3323）', async () => {
    apiGetMock.mockResolvedValue({
      url: 'https://x/fresh-3',
      downloadUrl: 'https://x/dl/3',
      contentType: 'video/mp4',
      videoCodec: 'hevc',
    })
    render(<AttachmentPreview items={[att(3, 'video/mp4')]} index={0} open onClose={() => {}} />)
    await waitFor(() => expect(document.querySelector('video')).toBeTruthy())

    // 第一次报错：刷新预签名 URL 再试（URL 过期可自愈）
    fireEvent.error(document.querySelector('video')!)
    await waitFor(() => expect(document.querySelector('video')?.getAttribute('src')).toBe('https://x/fresh-3'))
    expect(apiGetMock).toHaveBeenCalledWith('/attachments/3')

    // 第二次报错：不再转圈，给出原因与下载出口
    fireEvent.error(document.querySelector('video')!)
    await waitFor(() => expect(screen.getByText(/HEVC|H\.265/)).toBeInTheDocument())
    const link = screen.getByRole('link', { name: /下载视频/ })
    expect(link).toHaveAttribute('href', 'https://x/dl/3')
    expect(screen.getByRole('button', { name: /重\s*试/ })).toBeInTheDocument()
  })

  it('刷新回来的 URL 与当前逐字相同（同秒签名的确定性 URL）⇒ 主动 load 再试，不卡死在坏视频上', async () => {
    const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
    apiGetMock.mockResolvedValue({ url: 'https://x/3', downloadUrl: 'https://x/dl/3' })
    render(<AttachmentPreview items={[att(3, 'video/mp4')]} index={0} open onClose={() => {}} />)
    await waitFor(() => expect(document.querySelector('video')).toBeTruthy())

    fireEvent.error(document.querySelector('video')!)
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
    // 再失败一次（同 URL）走兜底，仍能拿到下载入口
    fireEvent.error(document.querySelector('video')!)
    await waitFor(() => expect(screen.getByText(/HEVC|H\.265/)).toBeInTheDocument())
    expect(screen.getByRole('link', { name: /下载视频/ })).toHaveAttribute('href', 'https://x/dl/3')
  })

  it('加载失败显示错误与重试，不白屏', async () => {
    fetchMock.mockResolvedValue(new Response('nope', { status: 500 }))
    render(<AttachmentPreview items={[att(4)]} index={0} open onClose={() => {}} />)
    await waitFor(() => expect(screen.getByText(/附件加载失败/)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /重\s*试/ })).toBeInTheDocument()
  })
})
