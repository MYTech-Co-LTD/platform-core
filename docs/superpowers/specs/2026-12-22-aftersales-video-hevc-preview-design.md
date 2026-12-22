# 售后视频在 PC 管理后台预览失败：HEVC（H.265）不兼容——兜底提示 + 服务端转 H.264 预览

> 日期：2026-12-22　状态：已批准（人裁：先做 B 兜底，再做 A 转码；issue #3323 B / #3324 A）
> 相关：售后移动端附件上传（spec §2.3 预签名直传）、`modules/aftersales/console/tickets/AttachmentPreview.tsx`

## 1. 现象与根因

管理端（PC 浏览器）点开售后工单的视频附件预览失败。查生产数据（2026-12-22）：

- 当天管理员（Windows Firefox 162）点开失败的两个视频是 **AS-00000249 的附件 1058**（10:02）
  与 **AS-00000254 的附件 1080**（09:59）。两件对象都在桶里、字节完整、预签名 GET 与 Range 分段都正常
  （206），但视频轨道编码都是 **HEVC / H.265（`hvc1`）**，外壳是 MP4（`isom`）。
- Windows 的 Firefox / Chrome / Edge 默认不能解码 HEVC（需系统 HEVC 扩展 + 硬件支持）；Safari 可播。
- 全库 391 个视频附件按轨道编码统计：

  | 容器 / 编码 | 数量 | 说明 |
  |---|---|---|
  | `video/mp4` + H.264 | 179 | 正常播放 |
  | `video/quicktime`（.mov）+ H.264 | 105 | iPhone 录像；Firefox 同样能播 |
  | **`video/mp4` + HEVC** | **70** | **预览失败的来源**（65 个 `isom` + 5 个 `mp42`） |
  | 对象缺失（`NoSuchKey`） | 37 | 全部 `ticket_id is null`（未提交的孤儿行），与预览无关 |

- 旁证：`GET /attachments/:id` 只会在 `<video>` 的 `onError` 重试路径里被调用。最近 7 天这些重试请求对应的附件，
  除 1 条（H.264 .mov，疑为预签名过期）外**全部是 HEVC**。
- 上传侧不转码（移动端原样直传）；问题在**播放端缺少对应解码器**，由平台兼容。

## 2. 方案（C：先 B 后 A）

### B. 兜底：播不了要说清楚，并给下载出口

1. **服务端** `GET /attachments/:id` 响应增加 `downloadUrl`：对**原对象**的预签名 GET，带
   `ResponseContentDisposition: attachment; filename="attachment-<id>.<ext>"`（ZOS 实测支持，见 §4）。
   `url` 语义不变（原对象预签名）。`ZosStorage.presignGet` 增加可选第三参 `{ responseContentDisposition }`。
2. **控制台** `AttachmentPreview`：
   - 视频 `<video>` 报错仍先走一次「刷新预签名 URL 再试」（URL 过期可自愈）；
   - 第二次报错（重试后仍失败）展示明确文案：
     「视频无法在当前浏览器播放。可能是 H.265 / HEVC 编码（Firefox / Chrome / Edge 需要系统解码器支持），
     请下载后用本地播放器观看。」并显示「下载视频」按钮（指向 `downloadUrl`）；保留「重试」。
   - `attachment-cache.ts` 的 `/attachments/:id` 调用改为缓存整份详情（`url` / `downloadUrl` / 后续 A 的
     `previewUrl`），供错误分支直接取下载地址。
3. 验收：`AttachmentPreview.test.tsx` 新增失败兜底用例（视频 `error` 两次 → 出现文案与下载链接）；
   route 测试断言 `downloadUrl` 带 `response-content-disposition` 且 `url` 不带；storage 测试断言签名参数。

### A. 根治：服务端把非 H.264 的视频转一份 H.264 预览版

#### A.1 数据（迁移 `017_attachment_preview.sql`，幂等）

`aftersales.ticket_attachment` 加列：

| 列 | 类型 | 语义 |
|---|---|---|
| `video_codec` | `text not null default ''` | `ffprobe` 探测到的视频轨编码（`h264` / `hevc` / …）；未探测为 `''` |
| `preview_status` | `text not null default ''` | `''` 未处理 · `not_needed`（H.264，无需转码）· `ready` · `failed` |
| `preview_object_key` | `text not null default ''` | 预览版对象 key；仅 `ready` 时非空 |
| `preview_error` | `text not null default ''` | 最近一次失败原因（截断 500 字符） |
| `preview_attempts` | `int not null default 0` | 失败次数；达到 3 次转 `failed`，不再自动重试 |

只处理**已认领**（`ticket_id is not null`）的视频附件；未提交的孤儿行交给附件 GC。
预览版对象 key = `<object_key>.preview.mp4`（同桶、同 `storage_ref`）。
迁移全部 `add column if not exists`，重复执行零效果。

#### A.2 转码任务（平台调度器：`aftersales.attachment_transcode`）

- **判据 = 业务动作**（售后附件的视频转码）⇒ 平台调度器（AGENTS.md「调度归属」），不是 openship job。
- 领域逻辑 `modules/aftersales/domain/attachment-transcode.ts`（可注入依赖、可单测）：
  - 候选：`ticket_id is not null and content_type like 'video/%' and preview_status = '' and preview_attempts < 3`，
    按 id **降序**（新上传优先）、每租户 `limit`（默认 20，`--limit` 可调）。
  - 每件：先 `ffprobe` 直接探测预签名 GET URL（Range 只取 moov 等少量字节，不下载整段）取视频轨 `codec_name`：
    - `h264` ⇒ `video_codec='h264', preview_status='not_needed'`（不生成预览版）。
    - 其它编码（`hevc` 为主，也覆盖 av1/vp9/mp4v 等）⇒ **此时才**下载原对象到临时文件 → `ffmpeg` 转码为 H.264/AAC MP4
      （`libx264 -preset veryfast -crf 26 -pix_fmt yuv420p`，长边上限 1920、`-movflags +faststart`，
      `-map 0:a:0?` 无音轨兼容）→ 上传到 `<object_key>.preview.mp4`（`Content-Type: video/mp4`）→
      `preview_status='ready', preview_object_key=…, video_codec=…`。
    - 失败（下载/probe/转码/上传）⇒ `preview_attempts += 1`、记 `preview_error`；第 3 次标 `failed`。
      逐行提交、单件失败不影响其他件；单件转码超时 180s，整 job 超时 10 分钟。
  - 上传成功后若行已被删除（`update` 影响 0 行）⇒ 尽力删除刚上传的预览对象，不留孤儿。
  - 临时文件落在 `os.tmpdir()` 下独立目录，结束（含失败）即清理。
- 存储：`ZosStorage` 增加 `downloadToFile(key, destPath)` 与 `putFile(key, filePath, contentType)`（流式，不整段进内存）。
- 脚本 `scripts/aftersales-attachment-transcode.mjs`（照 `aftersales-attachment-gc.mjs` 的骨架）：
  逐租户用宿主 `resolveTenantStorage` 解析配置（三态判定不重写）、按行上 `storage_ref` 归桶、
  `--org` / `--limit` / `--dry-run`（默认 dry-run，registry 排班带 `--apply`）、每轮写一条
  `platform.audit`（`attachment.transcode`，含 scanned/ready/not_needed/failed/errors 计数）。
  退出码：0 = 跑完（含单件失败已记账）；1 = 租户级错误；2 = 缺 env / 参数非法。
- 注册 `apps/server/src/scheduler/registry.ts`：`key: 'aftersales.attachment_transcode'`，`scope: 'platform'`，
  `requiresEnv: ['DATABASE_URL']`，`cron: '*/10 * * * *'`（UTC），`timeoutMs: 600000`，`maxAttempts: 2`，
  `expectedIntervalSecs: 600`，`args: ['--apply']`。seed 恒 `enabled=false`；部署后手动跑一轮核对，再置
  `enabled=true`（`deploy/jobs.md` §四步，本 job 无 openship 对应作业、跳过第 3 步）。
- 镜像：`deploy/Dockerfile.server` 运行阶段 `apt-get install` 增加 `ffmpeg`（同阿里云镜像源）。
  `scheduler-platform` 跑在应用单元 `notify-worker` 容器（实测该容器已有 `AFTERSALES_ZOS_*` 五键与 `DATABASE_URL`）。
  应用单元部署会重建 worker，在跑的一件会被杀——行仍为未处理，下一轮重跑即可（行级幂等）。

#### A.3 读侧与播放

- `GET /tickets/:id` 的 `attachments[]` 增加 `previewUrl: string | null`（有 `preview_object_key` 时对该 key
  预签名，否则 `null`）；`url` 保持原对象预签名（导出/图片 fetch 语义不变）。
- `GET /attachments/:id` 增加 `previewUrl: string | null` 与 `videoCodec: string`（`downloadUrl` 已在 B 上线）。
- 控制台：
  - `videoUrl(item)` 优先 `item.previewUrl ?? item.url`；
  - 视频报错重试时用刷新回来的详情：有 `previewUrl` 且与当前 src 不同则换它再试（覆盖「打开时还没转码、
    现在有了」）；仍失败则进入 B 的兜底文案与下载入口。
- 删除清理：`ticket-delete` 与附件 GC（`attachment-gc.ts`）删除原对象时一并删除 `preview_object_key` 指向的对象；
  新增列在两边 `select` 里带上 `preview_object_key`。

## 3. 边界

- 转码前/转码中的新视频，第一次打开仍是 B 的兜底（提示 + 下载）；任务最多 10 分钟内会处理到。
- 历史 70 个 HEVC 视频：开闸后按每轮 ≤20 件（新到旧）消化；探测走 URL Range 很便宜，整批约 2–4 小时。
- 不做客户端转码、不做实时转码（macOS Safari 在场时不转也本来能播的情况会照常转出一份，简单一致优先）。
- 本次只覆盖售后模块视频附件；其他模块不涉及。

## 4. 实测依据（2026-12-22，生产只读 + 本地真跑）

- 附件 1058 / 1080：`ftyp` = `isom`（brands `isom/iso2/mp41`），视频轨 `hvc1`、音频 `mp4a`；对象 `HeadObject` 正常。
- ZOS 预签名 GET 支持 `Range`（206，`Accept-Ranges: bytes`）与 `response-content-disposition` /
  `response-content-type` 查询参数（实测改写响应头成功）。
- 应用单元 `notify-worker` 容器现有 env 含 `AFTERSALES_ZOS_*`、`DATABASE_URL`、`SCHEDULER_ENABLED`、
  `SCHEDULER_JOB_GROUPS`；无 `ffmpeg`（本次加）。`platform.job_schedule` 里 `aftersales.attachment_gc` 已
  `enabled=true`，证明 platform 域调度真实在跑。
- **候选顺序/探测方式**（开闸前订正，issue #3329）：原设计按 id 升序 + 每件下载整段再 probe，会让新上传排在全量历史视频后等 ~11 小时；改为 id 降序 + `ffprobe <预签名 URL>`（实测只发 `bytes=0-` / `bytes=48-` 两次小请求即得 codec），仅需转码时才下载。默认 limit 6→20。
- **SDK 流式上传的坑**（本地实测）：`@aws-sdk/client-s3` v3 默认（WHEN_SUPPORTED）给流式 `PutObject` 自动加校验和，
  把 Body 包成 aws-chunked 编码（1000 字节文件到桶里变成 1043 字节）。ZOS 是否支持该编码未验证 ⇒ `putFile`
  单独用一个 `requestChecksumCalculation: 'WHEN_REQUIRED'` 的 client（流式 Body 原样发），上传后 `HeadObject`
  核对字节数；预签名路径仍用原 client（行为不变）。
- 本地端到端（真 ffmpeg + 假 S3 桩 + dev-stack）：HEVC 样本 → `ffprobe hevc` → 转出 `h264 640x360` 预览对象
  字节数一致 → `GET /attachments/:id` 回 `previewUrl`/`videoCodec` → Edge 打开预览播的是 `.preview.mp4`
  （readyState=4）；H.264 样本走 `not_needed`（不生成预览版）、仍播原对象。
