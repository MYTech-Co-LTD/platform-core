// attachment-transcode.test.ts — 视频附件转 H.264 预览版（#3324）。
//
// 分两层：
//   ① 纯函数（无需 DB）：预览 key 形状、编码判定、ffprobe/ffmpeg 参数；
//   ② 编排（需要 DATABASE_URL）：候选筛选、成功/失败状态机、重试上限、行被删的竞态清理。
// 真正的 ffmpeg 执行在脚本层（`scripts/aftersales-attachment-transcode.mjs`），这里用替身注入，
// 不依赖本机装没装 ffmpeg（CI 的 runner 不保证有）。
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { applyMigrations } from '../test-util'
import {
  PREVIEW_CONTENT_TYPE,
  StorageUnresolvedError,
  TRANSCODE_MAX_ATTEMPTS,
  ffmpegTranscodeArgs,
  ffprobeArgs,
  needsTranscode,
  previewKeyFor,
  runAttachmentTranscode,
  selectTranscodeCandidates,
  type ConvertOutcome,
  type TranscodeCandidate,
} from './attachment-transcode'

describe('纯函数', () => {
  it('previewKeyFor：同 object_key 前缀加 .preview.mp4（同桶、同 storage_ref）', () => {
    expect(previewKeyFor('aftersales/acme/req/u1')).toBe('aftersales/acme/req/u1.preview.mp4')
  })

  it('needsTranscode：只有 h264 不需要转（大小写/空白归一），其余编码都要转', () => {
    expect(needsTranscode('h264')).toBe(false)
    expect(needsTranscode(' H264 ')).toBe(false)
    expect(needsTranscode('hevc')).toBe(true)
    expect(needsTranscode('av1')).toBe(true)
    expect(needsTranscode('vp9')).toBe(true)
    expect(needsTranscode('')).toBe(true)
  })

  it('ffprobeArgs：取第一条视频轨的 codec_name（纯文本、无字段名）', () => {
    const args = ffprobeArgs('/tmp/src')
    expect(args).toEqual([
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name',
      '-of', 'default=nw=1:nk=1', '/tmp/src',
    ])
  })

  it('ffmpegTranscodeArgs：H.264 + AAC + faststart、8bit yuv420p、长边 ≤1920、无音轨也兼容', () => {
    const args = ffmpegTranscodeArgs('/tmp/src', '/tmp/out.mp4')
    const at = (flag: string) => args[args.indexOf(flag) + 1]
    expect(args[0]).toBe('-y')
    expect(args[args.length - 1]).toBe('/tmp/out.mp4')
    expect(at('-c:v')).toBe('libx264')
    expect(at('-preset')).toBe('veryfast')
    expect(at('-crf')).toBe('26')
    expect(at('-pix_fmt')).toBe('yuv420p')
    expect(at('-movflags')).toBe('+faststart')
    expect(at('-c:a')).toBe('aac')
    // 可选音轨（没有音轨的录屏不能因此失败）
    expect(args[args.indexOf('-map', args.indexOf('-map') + 1) + 1]).toBe('0:a:0?')
    // 缩放表达式：长边封顶 1920，宽取偶数（x264 yuv420p 要求偶数尺寸）
    const vf = at('-vf')
    expect(vf).toContain('min(1920,iw)')
    expect(vf).toContain('h=-2')
    expect(vf).toContain('trunc(')
  })

  it('PREVIEW_CONTENT_TYPE 是 video/mp4', () => {
    expect(PREVIEW_CONTENT_TYPE).toBe('video/mp4')
  })
})

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip
const ORG = 'test-aftersales-transcode'
const REF = 's3|https://zos.test|after-sales'

async function seedTicket(pool: Pool, code: string): Promise<number> {
  const r = await pool.query<{ id: string }>(
    `insert into aftersales.ticket(org, source_id, code) values ($1, $2, $3) returning id`,
    [ORG, `src-${code}`, code],
  )
  return Number(r.rows[0].id)
}

/** 造附件行；默认挂在一张新票上（已认领）。ticketId 传 null 造未认领孤儿。 */
async function seedAttachment(
  pool: Pool,
  key: string,
  opts: { contentType?: string; ticketId?: number | null; status?: string; attempts?: number } = {},
): Promise<{ id: number; objectKey: string }> {
  const ticketId = opts.ticketId === undefined ? await seedTicket(pool, `AS-${key}`) : opts.ticketId
  const objectKey = `aftersales/${ORG}/${key}/u`
  const r = await pool.query<{ id: string }>(
    `insert into aftersales.ticket_attachment(
       org, ticket_id, client_request_id, object_key, content_type, size_bytes, uploader_openid,
       storage_ref, preview_status, preview_attempts)
     values ($1, $2, $3, $4, $5, 100, 'openid-x', $6, $7, $8) returning id`,
    [ORG, ticketId, `cr-${key}`, objectKey, opts.contentType ?? 'video/mp4', REF, opts.status ?? '', opts.attempts ?? 0],
  )
  return { id: Number(r.rows[0].id), objectKey }
}

describePg('视频转码编排（需要 DATABASE_URL）', () => {
  const pool = new Pool({ connectionString: dbUrl })

  beforeEach(async () => {
    await applyMigrations(pool)
    await pool.query('delete from aftersales.ticket_attachment where org = $1', [ORG])
    await pool.query('delete from aftersales.ticket where org = $1', [ORG])
  })
  afterAll(async () => {
    expect(pool.ended, '池在本 afterAll 之前已被 end——有别的钩子提前收摊').toBe(false)
    await pool.query('delete from aftersales.ticket_attachment where org = $1', [ORG]).catch(() => {})
    await pool.query('delete from aftersales.ticket where org = $1', [ORG]).catch(() => {})
    await pool.end().catch(() => {})
  })

  const row = async (id: number) => {
    const r = await pool.query(
      `select video_codec, preview_status, preview_object_key, preview_error, preview_attempts::int as preview_attempts
         from aftersales.ticket_attachment where org = $1 and id = $2`, [ORG, id])
    return r.rows[0]
  }

  it('selectTranscodeCandidates：只挑「已认领 + 视频 + 待处理 + 未超重试上限」，按 id **降序**（新上传优先）', async () => {
    const ok1 = await seedAttachment(pool, 'ok-1')
    const ok2 = await seedAttachment(pool, 'ok-2', { contentType: 'video/quicktime' })
    await seedAttachment(pool, 'img', { contentType: 'image/jpeg' })
    await seedAttachment(pool, 'orphan', { ticketId: null })
    await seedAttachment(pool, 'done', { status: 'not_needed' })
    await seedAttachment(pool, 'ready', { status: 'ready' })
    await seedAttachment(pool, 'failed', { status: 'failed' })
    await seedAttachment(pool, 'maxed', { attempts: TRANSCODE_MAX_ATTEMPTS })
    const cands = await selectTranscodeCandidates(pool, ORG, 10)
    // 新上传（id 大）排在前面——新视频不用等历史积压
    expect(cands.map((c) => c.id)).toEqual([ok2.id, ok1.id])
    expect(cands[0]).toMatchObject({ objectKey: ok2.objectKey, storageRef: REF, contentType: 'video/quicktime' })
    // limit 生效：取 1 条 = 最新的那条
    expect((await selectTranscodeCandidates(pool, ORG, 1)).map((c) => c.id)).toEqual([ok2.id])
  })

  it('dryRun：只报告候选，不调用 convert、不动库', async () => {
    const a = await seedAttachment(pool, 'dry')
    let calls = 0
    const report = await runAttachmentTranscode({
      pool, org: ORG, limit: 10, dryRun: true,
      convert: async () => { calls += 1; return { status: 'not_needed', codec: 'hevc' } },
    })
    expect(report).toMatchObject({ dryRun: true, scanned: 1, ready: 0, notNeeded: 0, failed: 0 })
    expect(calls).toBe(0)
    expect(await row(a.id)).toMatchObject({ preview_status: '', video_codec: '', preview_object_key: '' })
  })

  it('h264 ⇒ not_needed，不要求预览对象', async () => {
    const a = await seedAttachment(pool, 'h264')
    const seen: TranscodeCandidate[] = []
    const report = await runAttachmentTranscode({
      pool, org: ORG, limit: 10, dryRun: false,
      convert: async (cand, previewKey) => {
        seen.push(cand)
        expect(previewKey).toBe(previewKeyFor(cand.objectKey))
        return { status: 'not_needed', codec: 'h264' }
      },
    })
    expect(report).toMatchObject({ scanned: 1, notNeeded: 1, ready: 0, failed: 0 })
    expect(seen[0]).toMatchObject({ objectKey: a.objectKey, contentType: 'video/mp4' })
    expect(await row(a.id)).toMatchObject({
      video_codec: 'h264', preview_status: 'not_needed', preview_object_key: '', preview_error: '',
    })
  })

  it('非 h264（hevc）⇒ ready，落 preview_object_key = <object_key>.preview.mp4', async () => {
    const a = await seedAttachment(pool, 'hevc')
    const report = await runAttachmentTranscode({
      pool, org: ORG, limit: 10, dryRun: false,
      convert: async (_c, previewKey) => { expect(previewKey).toBe(`${a.objectKey}.preview.mp4`); return { status: 'ready', codec: 'hevc' } },
    })
    expect(report).toMatchObject({ scanned: 1, ready: 1, failed: 0 })
    expect(await row(a.id)).toMatchObject({
      video_codec: 'hevc', preview_status: 'ready', preview_object_key: `${a.objectKey}.preview.mp4`, preview_error: '',
    })
  })

  it('失败重试：每次 attempts+1、记 preview_error；第 3 次标 failed，之后不再进入候选', async () => {
    const a = await seedAttachment(pool, 'bad')
    const long = 'x'.repeat(800) + ' 末尾'
    const run = () => runAttachmentTranscode({
      pool, org: ORG, limit: 10, dryRun: false,
      convert: async () => { throw new Error(long) },
    })

    let r = await run()
    expect(r).toMatchObject({ failed: 1, ready: 0, notNeeded: 0 })
    expect(r.errors).toEqual([{ id: a.id, error: expect.stringMatching(/^x+/) }])
    let cur = await row(a.id)
    expect(cur).toMatchObject({ preview_status: '', preview_attempts: 1 })
    expect(cur.preview_error.length).toBe(500)

    await run()
    cur = await row(a.id)
    expect(cur).toMatchObject({ preview_status: '', preview_attempts: 2 })

    await run()
    cur = await row(a.id)
    expect(cur).toMatchObject({ preview_status: 'failed', preview_attempts: 3 })

    // 已是 failed：不再被选中
    expect(await selectTranscodeCandidates(pool, ORG, 10)).toEqual([])
    r = await run()
    expect(r.scanned).toBe(0)
  })

  it('storage_ref 解析不出桶 ⇒ skippedUnresolved、行原样（不算该行失败、不加次数）', async () => {
    const a = await seedAttachment(pool, 'ghost')
    const report = await runAttachmentTranscode({
      pool, org: ORG, limit: 10, dryRun: false,
      convert: async () => { throw new StorageUnresolvedError('s3|https://gone|b') },
    })
    expect(report.skippedUnresolved).toEqual([{ id: a.id, storageRef: 's3|https://gone|b' }])
    expect(report.errors).toEqual([])
    expect(await row(a.id)).toMatchObject({ preview_status: '', preview_attempts: 0 })
  })

  it('转换成功但行已被删（工单删除竞态）⇒ 清理刚上传的预览对象，不计 ready', async () => {
    const a = await seedAttachment(pool, 'vanished')
    const cleaned: string[] = []
    const report = await runAttachmentTranscode({
      pool, org: ORG, limit: 10, dryRun: false,
      convert: async (): Promise<ConvertOutcome> => {
        // 先删附件行再删工单（FK：ticket_attachment.ticket_id → ticket.id，反序会违反外键）
        await pool.query('delete from aftersales.ticket_attachment where org = $1 and id = $2', [ORG, a.id])
        await pool.query('delete from aftersales.ticket where org = $1 and code = $2', [ORG, 'AS-vanished'])
        return { status: 'ready', codec: 'hevc' }
      },
      cleanupOrphan: async (_cand, key) => { cleaned.push(key) },
    })
    expect(report).toMatchObject({ scanned: 1, ready: 0, failed: 0 })
    expect(cleaned).toEqual([`${a.objectKey}.preview.mp4`])
  })
})
