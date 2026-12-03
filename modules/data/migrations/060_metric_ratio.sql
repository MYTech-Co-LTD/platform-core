-- 060_metric_ratio.sql — 指标比率结构（2026-12-03）
--
-- 背景：率类指标在 L1 声明里写 `ratio: {numerator, denominator}`，但 sync 只物化了
-- 拼好的 `select_sql`（`sum(num) / nullif(sum(den), 0)`），分子/分母表达式在库里丢失。
-- 于是查询侧的合计路径只能 `sum(value)` —— 对比率等于把各粒度的比率相加，错。
--
-- 本列原样保存声明的分子/分母（不发散、不再编译），供 authorize 把合计下推成
-- `sum(numerator) / nullif(sum(denominator), 0)`；普通可加指标该列为 null。
--
-- 幂等：add column if not exists（迁移会被重复执行）。
alter table data.metrics
  add column if not exists ratio jsonb;
