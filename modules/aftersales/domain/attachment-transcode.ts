// attachment-transcode.ts — 视频附件「非 H.264 → H.264 预览版」的状态机（#3324）。
//
// 为什么需要：手机上传的视频有 HEVC（H.265）编码（生产 70/391），Windows 的 Firefox / Chrome / Edge
// 默认解不了；实测 ZOS 与预签名都正常，缺的是解码器。让客户升级系统不现实 ⇒ 服务端转一份
// H.264/AAC 的预览版（`<object_key>.preview.mp4`，同桶同 storage_ref），播放端优先播它。
//
// 分工（与附件 GC 同款）：本文件是判据与状态转换的**唯一实现**（可注入 convert 依赖、可单测）；
// `scripts/aftersales-attachment-transcode.mjs` 只做「逐租户解析配置 → 下载/probe/转码/上传 →
// 落审计」的编排，ffmpeg 只在脚本里调用。领域层不 import node:child_process。
//
// 状态机（`ticket_attachment.preview_status`）：
//   ''（未处理，仅已认领 ticket_id is not null 的视频行会被选中）
//     ├─ 探测 codec = h264 → not_needed（不生成预览版，原视频所有主流浏览器都能播）
//     ├─ 非 h264 且转码/上传成功 → ready + preview_object_key
//     └─ 失败 → preview_attempts+1、记 preview_error、状态留 ''（下一轮重试）；
//              第 3 次失败 → failed（不再自动重试，留给人工看 preview_error）
// `storage_ref` 解析不出桶 = 租户存储配置问题，不算该行失败：skip、行原样（与 GC 同款）。
import type { Pool } from 'pg'

export const TRANSCODE_DEFAULT_LIMIT = 20
export const TRANSCODE_MAX_LIMIT = 100
export const TRANSCODE_MAX_ATTEMPTS = 3
export const PREVIEW_CONTENT_TYPE = 'video/mp4'
export const PREVIEW_ERROR_MAX_CHARS = 500

/** 预览版对象 key：同 object_key 前缀加后缀（同桶、同 storage_ref，不新增归桶逻辑）。 */
export function previewKeyFor(objectKey: string): string {
  return `${objectKey}.preview.mp4`
}

/**
 * 是否要转码：只有 H.264 不需要（桌面浏览器通吃）。hevc（H.265）/ av1 / vp9 / mp4v 等都转——
 * 白名单只认 h264，避免「新编码出现时默认放行、到用户那头才炸」。
 */
export function needsTranscode(codec: string): boolean {
  return codec.trim().toLowerCase() !== 'h264'
}

/** ffprobe 取第一条视频轨的编码名。 */
export function ffprobeArgs(inputPath: string): string[] {
  return [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name',
    '-of', 'default=nw=1:nk=1', inputPath,
  ]
}

/**
 * ffmpeg 转 H.264 预览版的参数：
 *   · libx264 / preset veryfast / crf 26 / yuv420p —— 兼容性最好、耗时可控；
 *   · 长边封顶 1920、宽强制偶数（x264 yuv420p 要求宽高为 2 的倍数）；
 *   · -map 0:a:0? —— 无音轨的录屏也能转；-movflags +faststart —— 浏览器边下边播（moov 在头）。
 */
export function ffmpegTranscodeArgs(inputPath: string, outputPath: string): string[] {
  return [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', inputPath,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-pix_fmt', 'yuv420p',
    '-vf', "scale=w='trunc(min(1920,iw)/2)*2':h=-2",
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    outputPath,
  ]
}

export interface TranscodeCandidate {
  id: number
  objectKey: string
  storageRef: string
  contentType: string
  sizeBytes: number
  previewAttempts: number
}

export interface ConvertOutcome {
  status: 'not_needed' | 'ready'
  codec: string
}

/** `storage_ref` 解析不出桶（配置问题）——跳过该行、不加失败次数、不改状态。 */
export class StorageUnresolvedError extends Error {
  constructor(readonly storageRef: string) {
    super(`storage_ref 解析不出桶: ${storageRef}`)
    this.name = 'StorageUnresolvedError'
  }
}

export interface TranscodeReport {
  dryRun: boolean
  scanned: number
  notNeeded: number
  ready: number
  failed: number
  skippedUnresolved: { id: number; storageRef: string }[]
  errors: { id: number; error: string }[]
}

export interface TranscodeDeps {
  pool: Pool
  org: string
  limit: number
  dryRun: boolean
  /**
   * 下载原对象 → ffprobe 探测 → 非 h264 时转码并上传到 `previewKey`。
   * 抛错 = 该行本轮失败；抛 {@link StorageUnresolvedError} = 行原样跳过。
   */
  convert: (cand: TranscodeCandidate, previewKey: string) => Promise<ConvertOutcome>
  /** 转换成功但行已被删（工单删除竞态）时清理刚上传的预览对象；失败只吞掉（孤儿对象可人工处理）。 */
  cleanupOrphan?: (cand: TranscodeCandidate, previewKey: string) => Promise<void>
}

/**
 * 待转码候选：已认领（ticket_id is not null）、视频、未处理、未超重试上限。
 * **按 id 降序（新上传优先）**：新视频不用排在历史积压之后（升序会让新视频等 ~11 小时）。
 */
export async function selectTranscodeCandidates(
  pool: Pool,
  org: string,
  limit: number,
): Promise<TranscodeCandidate[]> {
  const r = await pool.query(
    `select id, object_key, storage_ref, content_type, size_bytes, preview_attempts
       from aftersales.ticket_attachment
      where org = $1
        and ticket_id is not null
        and content_type like 'video/%'
        and preview_status = ''
        and preview_attempts < $3
      order by id desc
      limit $2`,
    [org, limit, TRANSCODE_MAX_ATTEMPTS],
  )
  return r.rows.map((x) => ({
    id: Number(x.id),
    objectKey: x.object_key as string,
    storageRef: x.storage_ref as string,
    contentType: x.content_type as string,
    sizeBytes: Number(x.size_bytes),
    previewAttempts: Number(x.preview_attempts),
  }))
}

export async function runAttachmentTranscode(deps: TranscodeDeps): Promise<TranscodeReport> {
  const cands = await selectTranscodeCandidates(deps.pool, deps.org, deps.limit)
  const report: TranscodeReport = {
    dryRun: deps.dryRun, scanned: cands.length,
    notNeeded: 0, ready: 0, failed: 0, skippedUnresolved: [], errors: [],
  }
  if (deps.dryRun) return report

  for (const cand of cands) {
    const previewKey = previewKeyFor(cand.objectKey)
    try {
      const out = await deps.convert(cand, previewKey)
      if (!out.codec || !out.codec.trim()) throw new Error('未探测到视频轨编码（ffprobe 输出为空）')

      if (out.status === 'not_needed') {
        const r = await deps.pool.query(
          `update aftersales.ticket_attachment
              set video_codec = $1, preview_status = 'not_needed', preview_error = ''
            where org = $2 and id = $3 and ticket_id is not null`,
          [out.codec, deps.org, cand.id],
        )
        if ((r.rowCount ?? 0) > 0) report.notNeeded += 1
      } else {
        const r = await deps.pool.query(
          `update aftersales.ticket_attachment
              set video_codec = $1, preview_status = 'ready', preview_object_key = $2, preview_error = ''
            where org = $3 and id = $4 and ticket_id is not null`,
          [out.codec, previewKey, deps.org, cand.id],
        )
        if ((r.rowCount ?? 0) > 0) report.ready += 1
        else if (deps.cleanupOrphan) await deps.cleanupOrphan(cand, previewKey).catch(() => {})
      }
    } catch (err) {
      if (err instanceof StorageUnresolvedError) {
        report.skippedUnresolved.push({ id: cand.id, storageRef: err.storageRef })
        continue
      }
      const message = (err instanceof Error ? err.message : String(err)).slice(0, PREVIEW_ERROR_MAX_CHARS)
      const r = await deps.pool.query(
        `update aftersales.ticket_attachment
            set preview_attempts = preview_attempts + 1,
                preview_error = $1,
                preview_status = case when preview_attempts + 1 >= $2 then 'failed' else '' end
          where org = $3 and id = $4 and ticket_id is not null`,
        [message, TRANSCODE_MAX_ATTEMPTS, deps.org, cand.id],
      )
      if ((r.rowCount ?? 0) > 0) {
        report.failed += 1
        report.errors.push({ id: cand.id, error: message })
      }
    }
  }
  return report
}
