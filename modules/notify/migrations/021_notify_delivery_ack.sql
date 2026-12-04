-- 021_notify_delivery_ack.sql — dead 投递的处置（ack/close）：记「谁、何时、怎么处理的」（2026-12-04，#3105）
--
-- 为什么需要：
--   `dead` 是终态，但此前没有「已处理」语义。健康面只能靠 `DEAD_WINDOW_DAYS=7` 把旧行「熬出窗口」——
--   用时间掩盖状态缺失（实测：15 条 11-28 的配置缺口红到窗口结束，问题本身没人修）。
--   现在健康只看**未处置**的 dead：一条 dead 要么被重试（重新入队），要么被 ack（带说明结案）。
--
-- 三列都可空：null = 未处置（新行与历史行的自然态）。
alter table notify.delivery add column if not exists acknowledged_at timestamptz;
alter table notify.delivery add column if not exists acknowledged_by text;
alter table notify.delivery add column if not exists resolution text;

-- 历史收口：特性上线**之前**产生的 dead 不可能被 ack ⇒ 一次性标 system/legacy，否则上线即被
-- 全部历史 dead 按红。⚠️ 截止时刻是**固定字面量**（= 本迁移编写时刻），不是 now()：
--   迁移每次部署都会重跑，用 now() 会把两次部署之间新产生的、还没人处理的 dead 也误标成历史。
--   固定截止时刻保证：重跑幂等，且截止时刻之后的 dead 永远保持「未处置」直到有人认领。
update notify.delivery
   set acknowledged_at = now(),
       acknowledged_by = 'system',
       resolution = 'legacy: ack 特性上线前的历史 dead（根因见 #3100 / #3110）',
       updated_at = now()
 where status = 'dead'
   and acknowledged_at is null
   and created_at < timestamptz '2026-12-04 13:00:00+00';
