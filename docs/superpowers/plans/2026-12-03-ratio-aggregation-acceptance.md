# 比率指标聚合与目标报表 KPI/折线 —— 真机验收（2026-12-03）

> 计划：`2026-12-03-ratio-aggregation-rendering.md`；代码 PR #3060；pace 口径修复 PR #3062。
> 验收时间：2026-12-03 23:30（北京时间）。
> 生产：`platform-core-shanhai`（`proj_GLXUtN2bJ92DpPrS`），部署 `dep_HyqHb1qONT8DuK-x`
> （commit `ec982828`，含 #3060 与 #3062）。

## 部署与物化

- 迁移 `060_metric_ratio.sql` 已应用：`data.metrics.ratio` 列存在。
- `sync-data-semantics`：#3060 后首次物化 65 条 L1（20 条 ratio 刷新）；#3062 后 4 条 pace 刷新。
- `sync-data-semantics --check`：新增 0 / 更新 0 / 删除 0 / 未变 65（无漂移）。
- `goal-period-report --apply --republish` 重发 3 张报表，均为 v3，面板 = KPI×2 + 门店表 + 折线 + ai_text。

## 数字验收（2026-12）

仓库：`mart_goal_achievement__monthly_store_sale_all` / `__monthly_store_sale`（org=`shanhaiyiguo-org`）。
查询路径与报表一致：`authorize` 生成的 KPI（`total`）与折线（`dimensions=['bizday']`）SQL 直接执行。

| 指标 | mart 聚合 | authorize KPI | 呈现 |
|---|---|---|---|
| ALL 销售达成率 | 0.04228226075693707262 | 0.04228226075693707262 | 4.23% |
| ALL 配送达成率 | 0.04713334181774483202 | 0.04713334181774483202 | 4.71% |
| ALL 时间进度 | 0.09677419354838709677 | 0.09677419354838709677 | 9.68% |
| 3120 销售达成率 | 0.04069338960094345610 | 0.04069338960094345610 | 4.07% |
| 3120 配送达成率 | 0.03085911838991823455 | —（3120 模板无该槽） | 3.09% |
| 3120 时间进度 | 0.09677419354838709677 | 0.09677419354838709677 | 9.68% |

- ALL 实际/目标：销售 1,164,895.48 / 27,550,454；配送 744,038.12 / 15,785,813。
- 折线（ALL，按 bizday）：0.04228226075693707262（当前 mart 仅 `2026-12-01` 一个周期首日快照行）。
- 负对照：普通 `totalable=false` 且无 `ratio` 的指标放 KPI/line 仍被发布门拒（单测，未在生产造数）。

## pace 口径修复（#3062）

`days_elapsed` / `total_days` 为整数列，`sum/sum` 走整数除法恒为 0。四条 pace 声明分子改为
`sum(...days_elapsed)::numeric`；修复后 9.68%（717 / 7409）与 data-analysis 一致。

## 已知边界（不在本波）

- `mart_goal_achievement__*` 的 `bizday` 固定为**周期首日**（`(g.period || '-01')::date`），因此
  折线目前只有一个月内一个点。如需 data-analysis 那样的逐日累计节奏，需要把目标 mart 的粒度
  扩成「周期 × 日快照」——属数据面新工件，另立计划，不在本波（本波只补比率聚合语义与呈现能力）。
- 比率折线/柱状必须在 spec 里声明 `slice.dimensions`（服务端逐点重算）；没有则发布门返回
  `CHART_REQUIRES_SERVER_GROUPING`，避免渲染端把各粒度比率相加。
