-- 017_attachment_preview.sql — 视频附件 H.264 预览版（#3324，spec 2026-12-22-aftersales-video-hevc-preview-design §A.1）
--
-- 为什么需要：手机上传的视频里有一部分是 HEVC（H.265）编码（生产 70/391），Windows 的
-- Firefox / Chrome / Edge 默认解不了。平台在服务端转一份 H.264 预览版（`<object_key>.preview.mp4`），
-- 播放端优先播它。这些列就是该任务的状态机与结果指针。
--
-- 列语义：
--   video_codec         ffprobe 探测到的视频轨编码（h264 / hevc / …）；未探测为 ''
--   preview_status      '' 未处理 · not_needed（H.264，无需转码）· ready · failed（重试耗尽）
--   preview_object_key  预览版对象 key（仅 ready 非空）
--   preview_error       最近一次失败原因（截断 500 字符）
--   preview_attempts    失败次数；达到 3 次转 failed，不再自动重试
--
-- 幂等：全部 add column if not exists；已有行得到默认值（未处理态），不重写表。
alter table aftersales.ticket_attachment
  add column if not exists video_codec          text    not null default '',
  add column if not exists preview_status       text    not null default '',
  add column if not exists preview_object_key   text    not null default '',
  add column if not exists preview_error        text    not null default '',
  add column if not exists preview_attempts     integer not null default 0;
