#!/usr/bin/env node
// scripts/aftersales-attachment-transcode.mjs — 售后视频附件转 H.264 预览版（#3324；业务动作 ⇒ 平台调度器）。
//
// 为什么不是 openship job：改的是 `aftersales.ticket_attachment` 的行 + 租户桶里的对象，判据全在
// 本仓模块内（AGENTS.md「调度归属」）。为什么不是 host 上跑：worker 容器里已有 `AFTERSALES_ZOS_*`
// 五键与 `DATABASE_URL`（实测），镜像是同一份 `deploy/Dockerfile.server`（本次加了 ffmpeg）。
//
// **判据与状态机在别处**：`modules/aftersales/domain/attachment-transcode.ts`
// （候选筛选 / not_needed / ready / 失败重试上限 / 行被删竞态清理）。本脚本只做编排：
//   ① 逐租户解析存储配置——复用宿主 `resolveTenantStorage` 的三态判定；不重写一份。
//   ② 按**行上记录的 `storage_ref`** 归桶（`storageCandidatesFor` 含平台默认，与读侧同语义）。
//   ③ 真干活的三个外部动作：下载原对象 → `ffprobe` 探 codec → 非 H.264 时 `ffmpeg` 转码 → 上传预览版。
//   ④ 落审计（`attachment.transcode`，actor 标 job）。
//
// 退出码：0 = 正常（含 0 候选、含单件失败已记账）；1 = 有租户报错；2 = 缺 env / 参数非法。
// 安全缺省：**dry-run**（只列候选）；真转必须显式 `--apply`（registry 排班带 `--apply`）。
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveTenantStorage } from '../apps/server/src/tenant-storage.ts'
import { storageCandidatesFor, storageResolverFor } from '../modules/aftersales/storage.ts'
import { writeAudit } from '../modules/aftersales/domain/audit.ts'
import {
  PREVIEW_CONTENT_TYPE,
  StorageUnresolvedError,
  TRANSCODE_DEFAULT_LIMIT,
  TRANSCODE_MAX_LIMIT,
  ffmpegTranscodeArgs,
  ffprobeArgs,
  needsTranscode,
  runAttachmentTranscode,
} from '../modules/aftersales/domain/attachment-transcode.ts'

/** 审计里的 actor：固定前缀标「job 跑的」，与真人操作（openid）区分开。 */
export const TRANSCODE_JOB_ACTOR = 'job:aftersales.attachment_transcode'

/** 外部二进制（镜像里由 deploy/Dockerfile.server 的 apt 包提供）。 */
const FFMPEG_BIN = 'ffmpeg'
const FFPROBE_BIN = 'ffprobe'
const PROBE_TIMEOUT_MS = 30_000
const TRANSCODE_TIMEOUT_MS = 180_000

/**
 * 解析命令行。未知参数一律抛（exit 2）——静默忽略 `--aply` 这类笔误 = 以为转了其实只跑了 dry-run。
 * @param {string[]} argv
 * @returns {{ apply: boolean, org: string, limit: number }}
 */
export function parseArgs(argv) {
  /** @type {{ apply: boolean, org: string, limit: number }} */
  const out = { apply: false, org: '', limit: TRANSCODE_DEFAULT_LIMIT }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    const eq = a.indexOf('=')
    const name = eq === -1 ? a : a.slice(0, eq)
    /** 取下个参数（支持 `--x=1` 与 `--x 1` 两种写法） */
    const value = () => {
      if (eq !== -1) return a.slice(eq + 1)
      const v = argv[i + 1]
      if (v === undefined) throw new Error(`参数 ${name} 缺值`)
      i += 1
      return v
    }
    if (a === '--apply') out.apply = true
    else if (name === '--org') out.org = value()
    else if (name === '--limit') out.limit = intArg(name, value(), 1, TRANSCODE_MAX_LIMIT)
    else throw new Error(`未知参数：${a}`)
  }
  return out
}

/**
 * 严格整数参数（`Number('') === 0` 这类宽松解析会静默变成「转 0 条」）。
 * @param {string} name @param {string} raw @param {number} min @param {number} max
 */
function intArg(name, raw, min, max) {
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`参数 ${name} 必须是 ${min}–${max} 的整数，收到 ${JSON.stringify(raw)}`)
  }
  return n
}

/**
 * 取要处理的租户行。`--org` 给定时只处理那一个（不存在 = 报错，不静默 0 租户）。
 * @param {any} pool
 * @param {string} org casdoor_org（= 模块里的 identity.orgId）
 */
export async function selectTenants(pool, org) {
  const sql = org === ''
    ? 'select * from platform.tenant order by casdoor_org'
    : 'select * from platform.tenant where casdoor_org = $1'
  const { rows } = await pool.query(sql, org === '' ? [] : [org])
  return rows
}

/**
 * 跑一个外部命令并回 stdout。失败把 stderr 尾部带进错误信息（ffmpeg 的报错在 stderr）。
 * @param {string} bin @param {string[]} args @param {number} timeoutMs @returns {Promise<string>}
 */
function runFile(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const tail = String(stderr || '').trim().slice(-300)
        reject(new Error(`${bin} 失败: ${err.message}${tail ? ` — ${tail}` : ''}`))
        return
      }
      resolve(String(stdout))
    })
  })
}

/**
 * 探测视频轨编码（第一条视频轨的 codec_name）。source 可以是本地文件路径，也可以是 HTTP(S)
 * 预签名 URL——ffprobe 用 Range 只取 moov 等元数据，不下载整段（本地实测两次小请求即得 codec）。
 * @param {string} source @returns {Promise<string>}
 */
export async function probeCodec(source) {
  const out = await runFile(FFPROBE_BIN, ffprobeArgs(source), PROBE_TIMEOUT_MS)
  return String(out).trim().split(/\r?\n/)[0]?.trim() ?? ''
}

/**
 * 转码成 H.264 预览版（写本地输出文件）。
 * @param {string} srcPath @param {string} dstPath @returns {Promise<void>}
 */
export async function transcodeToH264(srcPath, dstPath) {
  await runFile(FFMPEG_BIN, ffmpegTranscodeArgs(srcPath, dstPath), TRANSCODE_TIMEOUT_MS)
}

/**
 * 造一个 `convert(cand, previewKey)`：**预签名 URL 直接 probe** → （仅非 h264）下载 → 转码 → 上传预览版。
 * H.264 只探不下载（ffprobe Range 取 moov；省掉整段下载，轮次才消化得动历史积压）。
 * 临时文件落在同目录的 mkdtemp 下，结束（含失败）即删。
 * @param {(ref: string) => import('../modules/aftersales/storage.ts').ZosStorage | null} resolve
 */
export function makeConverter(resolve) {
  /**
   * @param {import('../modules/aftersales/domain/attachment-transcode.ts').TranscodeCandidate} cand
   * @param {string} previewKey
   */
  return async (cand, previewKey) => {
    const storage = resolve(cand.storageRef)
    if (!storage) throw new StorageUnresolvedError(cand.storageRef)

    // 探测走预签名 GET URL（TTL 10 分钟，够 probe）；只有要转码才把原对象落到本地
    const probeUrl = await storage.presignGet(cand.objectKey)
    const codec = await probeCodec(probeUrl)
    if (!needsTranscode(codec)) return { status: /** @type {const} */ ('not_needed'), codec }

    const dir = await mkdtemp(path.join(os.tmpdir(), 'aftersales-transcode-'))
    try {
      const src = path.join(dir, 'src')
      const dst = path.join(dir, 'preview.mp4')
      await storage.downloadToFile(cand.objectKey, src)
      await transcodeToH264(src, dst)
      await storage.putFile(previewKey, dst, PREVIEW_CONTENT_TYPE)
      return { status: /** @type {const} */ ('ready'), codec }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

/**
 * 主流程：逐租户转码。单租户失败不拖累其他租户（记录后继续），最终以退出码汇总。
 * @param {any} pool
 * @param {{ apply: boolean, org: string, limit: number }} opts
 * @returns {Promise<{ processed: number, skipped: number, failed: number }>}
 */
export async function runTranscodeJob(pool, opts) {
  const tenants = await selectTenants(pool, opts.org)
  const tally = { processed: 0, skipped: 0, failed: 0 }
  if (tenants.length === 0) {
    // `--org` 指向不存在的租户 = 调用方写错了 ⇒ 判红（静默 0 租户是「跑成功了」的假绿）
    if (opts.org !== '') throw new Error(`platform.tenant 里没有租户 --org=${JSON.stringify(opts.org)}`)
    console.warn('aftersales-attachment-transcode: platform.tenant 为空——无事可做')
    return tally
  }

  for (const row of tenants) {
    const org = row.casdoor_org
    try {
      const cfg = resolveTenantStorage(row)
      // undefined = 部分填写（不注入，**绝不回落平台桶**）——与 GC 同款显式跳过
      if (!cfg) {
        console.warn(
          `[skip] org=${org} 存储配置不可用：租户五个存储字段只填了一部分`
            + '（或五个都没填、而平台默认 env 也不全）—— 不替它下载/上传，请先补齐或清空。',
        )
        tally.skipped += 1
        continue
      }
      const cands = storageCandidatesFor(cfg)
      if (cands.all.length === 0) {
        console.warn(`[skip] org=${org} 没有任何可用存储配置（ZOS_NOT_CONFIGURED 同义）。`)
        tally.skipped += 1
        continue
      }
      const resolve = storageResolverFor(cands)

      const report = await runAttachmentTranscode({
        pool,
        org,
        limit: opts.limit,
        dryRun: !opts.apply,
        convert: makeConverter(resolve),
        cleanupOrphan: async (cand, previewKey) => {
          const s = resolve(cand.storageRef)
          if (s) await s.deleteObject(previewKey)
        },
      })

      await writeAudit(pool, {
        org,
        actor: TRANSCODE_JOB_ACTOR,
        action: 'attachment.transcode',
        target: '',
        detail: {
          dryRun: report.dryRun,
          limit: opts.limit,
          scanned: report.scanned,
          notNeeded: report.notNeeded,
          ready: report.ready,
          failed: report.failed,
          unresolved: report.skippedUnresolved.length,
          errors: report.errors.length,
          errorSample: report.errors.slice(0, 10),
        },
      })

      console.log(
        `aftersales-attachment-transcode: org=${org} dryRun=${report.dryRun} scanned=${report.scanned} `
          + `ready=${report.ready} notNeeded=${report.notNeeded} failed=${report.failed} `
          + `unresolved=${report.skippedUnresolved.length}（limit=${opts.limit}）`,
      )
      for (const u of report.skippedUnresolved.slice(0, 20)) {
        console.warn(`  [unresolved] org=${org} id=${u.id} storage_ref=${JSON.stringify(u.storageRef)}`)
      }
      for (const e of report.errors.slice(0, 20)) {
        console.warn(`  [error] org=${org} id=${e.id}: ${e.error}`)
      }
      if (report.errors.length > 0) tally.failed += 1
      else tally.processed += 1
    } catch (err) {
      console.error(`[error] org=${org}: ${err instanceof Error ? err.message : String(err)}`)
      tally.failed += 1
    }
  }
  return tally
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('aftersales-attachment-transcode: 缺 DATABASE_URL（从平台 env 取，勿 SSH 读机器状态）')
    process.exit(2)
  }
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(`aftersales-attachment-transcode: ${e instanceof Error ? e.message : e}`)
    process.exit(2)
  }
  const { Pool } = createRequire(import.meta.url)('pg')
  const pool = new Pool({ connectionString: url })
  try {
    const tally = await runTranscodeJob(pool, opts)
    process.exit(tally.failed > 0 ? 1 : 0)
  } catch (e) {
    console.error('aftersales-attachment-transcode 失败:', e instanceof Error ? e.message : e)
    process.exit(1)
  } finally {
    await pool.end()
  }
}
