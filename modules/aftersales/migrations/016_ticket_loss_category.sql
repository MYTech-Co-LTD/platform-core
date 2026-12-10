-- 016_ticket_loss_category.sql — 工单增加「损耗类别」快照（2026-12-10）
--
-- 损耗类别是**处理环节**的内部标注（处理弹窗里、售后提报规范性旁边），门店侧不可见。
-- 与品牌同一套快照纪律：存 code + 名称快照，字典后续改名不影响历史工单的展示。
-- 空串 = 未标注（选填，不阻断处理）。
alter table aftersales.ticket
  add column if not exists loss_category_code text not null default '',
  add column if not exists loss_category_name text not null default '';
