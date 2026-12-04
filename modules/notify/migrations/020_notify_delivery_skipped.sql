-- 020_notify_delivery_skipped.sql — 投递状态机补 `skipped`（通道级隔离）+ 事件状态补 `undeliverable`（2026-12-04）
--
-- 为什么需要（#3100 后续）：
--   · 收件人没有某通道地址（如公众号 openid）是**正常形态**，不是投递失败——此前记 `dead`，
--     把「这个人没绑公众号」和「投递能力坏了」混成一类（健康面因此被 15 条配置缺口按红 7 天）。
--   · 模板缺某通道内容时，旧 worker 把**整条投递（所有通道）**判死——`employee_approval.decided`
--     因此连 inapp 都没发出去（真实丢通知）。通道之间必须隔离。
--   · `skipped` = 该通道不适用（无地址 / 无内容 / 渲染失败），终态但**不是失败**；
--     规则的所有通道都 skipped ⇒ 事件级 `undeliverable`（这个人一条都没收到，真配置错误，健康判红）。
--
-- ⚠️ 约束名是生产实测值：delivery 的是 `delivery_v2_status_check`（002 建表时的内联 check），
--    event 的是 `event_status_check`（005 已订正过）。写错会让 drop ... if exists 静默 no-op，
--    随后 add 因旧约束仍在而报「已被违反」——幂等重跑也会炸。
alter table notify.delivery drop constraint if exists delivery_v2_status_check;
alter table notify.delivery add constraint delivery_v2_status_check
  check (status in ('pending', 'sent', 'failed', 'dead', 'suppressed', 'skipped'));

alter table notify.event drop constraint if exists event_status_check;
alter table notify.event add constraint event_status_check
  check (status in ('new', 'matched', 'no_rules', 'no_recipients', 'no_channel', 'invalid', 'undeliverable'));
