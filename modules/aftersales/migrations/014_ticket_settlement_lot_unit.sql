-- 014_ticket_settlement_lot_unit.sql — 工单冻结结算行的批次号与单位（2026-12-02）
--
-- 处理弹窗要只读展示「批次号 / 发货数量 / 单位」：
--   · 发货数量 = 已有的 basic_quantity（建单时冻结的结算行数量）；
--   · 批次号 / 单位 = 本迁移新增，建单时从 data.dim_settlement_order_line 的
--     lot_no / item_unit 冻结（与 settlement_price_minor 同一快照纪律：后续发布重跑不改历史工单）。
--
-- 存量工单：settlement_lot_no = ''（展示「—」），settlement_unit = NULL。
-- 幂等：add column if not exists。
alter table aftersales.ticket
  add column if not exists settlement_lot_no text not null default '',
  add column if not exists settlement_unit text;
