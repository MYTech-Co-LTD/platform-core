-- 062_settlement_line_out_time.sql — 结算行补出库时间（2026-12-18，#3307）
--
-- 背景：售后处理弹窗要展示工单挂的那张结算单（MO 调出单 / WO 批发出库单）的出库时间。
-- 口径人裁（2026-12-18）：出库时间 = 源单**审核时间**（审核即出库），不是制单时间 order_time。
-- 发布侧（scripts/lemeng/publish-dims.mjs）按 max(audit_time) 填本列；源列是 varchar，
-- 形如 '2026-12-16 16:48:26'（乐檬本地时间，无时区，与 order_time 同形）。
--
-- 幂等：add column if not exists（迁移会被重复执行）。
-- 可空：发布前 / 源无审核时间的行为 null——读侧（售后管理端详情按冻结自然键关联）取不到就显示「—」。
alter table data.dim_settlement_order_line
  add column if not exists order_out_time text;
