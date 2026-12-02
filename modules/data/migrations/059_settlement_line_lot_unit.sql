-- 059_settlement_line_lot_unit.sql — 结算行补批次号与单位（2026-12-02）
--
-- 背景：售后处理弹窗要展示「批次号 / 发货数量 / 单位」三个只读事实。
-- 批次号与单位在源 staging 里都有（stg_lemeng_transfer_out.lot_number / item_unit，
-- 批发单同列），但 014 的发布聚合按「单 × 商品 × 等级」把批次合并掉了。
--
-- lot_no 是**聚合值**：同一单同一商品可能来自多个批次，发布侧用「、」连接去重后的批次号；
-- 没有批次信息的行（老数据/源为空）落空串。item_unit 是该行的商品单位。
--
-- 幂等：add column if not exists（迁移会被重复执行）。
alter table data.dim_settlement_order_line
  add column if not exists lot_no text not null default '',
  add column if not exists item_unit text;
