# 目标看板 P2（层级树）真机验收

> 设计：`2026-12-04-goal-dashboard-p2-hierarchy-design.md`（#3122 + 订正）
> 计划：`2026-12-04-goal-dashboard-p2-hierarchy.md`
> 代码：数据面 #3131（issue #3132）；应用面 #3135（issue #3123）
> 验收时间：2026-12-04 深夜 ~ 2026-12-05 00:30（北京时间）

## 1. 交付物

- 数据面 `mart_goal_breakdown` 新列 7 个：`daily_sale_actual` / `daily_delivery_actual` /
  `remaining_daily_sale_target` / `remaining_daily_delivery_target` / `remaining_days` /
  `sale_data_day` / `delivery_data_day`；两张 level 表 `mart_goal_breakdown_war_zone`（68 行）/
  `_region_l2`（189 行）。
- L1 词表 **61 条** breakdown 指标（P1a 30 + P2 31）；`sync-data-semantics` 物化 126 条、`--check` 无漂移。
- 新面板 `hierarchy_table`（schema + 8 条写侧校验 + 页门枚举 + 事实包排除 + 自取组件 + 树拼装纯函数）。
- `goal_dashboard_p1` 模板：战区门店平表 → 战区/小区/门店三层 × 13 列；新期调度零改动。
- 看板重发为树版：2026-11 `a997cd98…` v4；2026-12 `c828e2f2…` v5（均 `published`）。

## 2. 数据面真机

```
sh /opt/lemeng-sync.sh 80ec5d8d…   → SYNC_OK 562/562
goals 物化（data.dbt_goals 同参）  → PASS=17 WARN=0 ERROR=0
```

行数（`staging.mart_goal_breakdown`）：

| 期 | total | war_zone | region_l2 | store |
|---|---:|---:|---:|---:|
| 2026-11 | 1 | 12 | 32 | 244 |
| 2026-12 | 1 | 12 | 32 | 239 |

两条新测试通过：`audit_mart_goal_breakdown_conservation`（三层 × 6 列逐层守恒）、
`audit_mart_goal_breakdown_daily_reference`（参考日 < 今天、缺参考日不得有当日值、剩余天数 ≥ 1）。

## 3. 口径差异与数值对账

**「当日」= 期内最新完整日**（不是 legacy 的「今天至今」；本 mart 是日档物化，今天的行只有半天）：

| 期 | 销售参考日 | 配送参考日 | 已过天数 | 剩余天数 | 当日销售（各层合计） | 当日配送（各层合计） |
|---|---|---|---|---:|---:|---:|---:|
| 2026-11 | 2026-11-30 | 2026-11-30 | 30 | 1 | — | — |
| 2026-12 | 2026-12-03 | 2026-12-03 | 4 | 27 | 426,417.30 | 348,259.78 |

- 各层（store / region_l2 / war_zone / total）当日合计逐层相等（426,417.30 / 348,259.78）；
- 手算抽检（账套 3120 门店 1）：目标 307,010.00 − 实际 16,953.10 = 290,056.90 ÷ 27 = **10,742.85**，
  与 `remaining_daily_sale_target` 回读一致；
- 其余 11 列口径与 legacy 一致；当日两列与 legacy 的差异只来自参考日定义（上表）。

## 4. 页面验收（真实浏览器，登录态 CDP）

页面：`https://platform.shanhaiyiguo.com/r/c828e2f2-04d8-400f-bba3-29abe90c4d45`（2026-12 树版 v5）。

| # | 判据 | 结果 |
|---|---|---|
| 1 | 无错误/警告告警 | 0 条 `.ant-alert` |
| 2 | 首屏只有战区行、按销售完成率降序 | 4 行：南部 6.83% → 西部 6.73% → 东部 6.51% → 中部 6.51% |
| 3 | 首屏批量请求数与状态 | 3 个 `/query/batch`，全部 200（树首层 13 度量按 12+1 分两片 + 品牌表 7 条一片） |
| 4 | 展开战区 → 小区 → 门店 | 小区按完成率降序；门店带「品牌 / 门店名」弱化前缀与门店行缩进 |
| 5 | 逐格对数（战区层，2026-12） | 南部：销售 387,509.90 / 6.83% / 当日销售 88,464.10，与 `mart_goal_breakdown` 聚合逐字一致 |
| 6 | 逐格对数（门店层，南部二区） | 首店 13,488.40 / 9.63%，与 SQL 一致 |
| 7 | 13 列齐全 | 销售目标/销售金额/销售完成率/配送目标/配送金额/配送完成率/当日销售/当日配送/剩余日均销售目标/剩余日均配送目标/配销比目标/配销比/出库毛利 |
| 8 | 截图 | `/tmp/p2-tree.png`（本机，不随仓交付） |

说明：页面首屏 KPI「销售达成率」为 **6.65%**（验收跨过北京时间零点，统计期间自动变为
2026-12-01 ~ 12-05，比 P1b 的 5.44% 多一天；同一时刻数据面各层合计与页面一致，非口径变化）。

窄屏（<768px）**未做真机**：CDP 代理不支持模拟视口。以 `HierarchyTable.test.tsx` 的窄屏用例为准
（只显示 mobileMeasures 三列、行末「详情」抽屉列出该层全部度量）。

## 5. 已知边界

- 完成率着色是**绝对达标**（`target: 1`，≥100% 绿 / <100% 红）；legacy 的「相对时间进度三色」在 P3。
- 目标类列不跨层守恒（legacy 的 total 目标 ≠ 门店目标之和，P1a §4-4）；守恒测试只断言实际类列。
- 封版无 as-of（更正会改写历史月达成率）；`outbound_profit` 无品类过滤（与 legacy 差 63.16，P1a §4-3）。
- 人工物化的**镜像版本**比参数更关键：第一次手动跑时 executor 镜像还是旧提交（同一 `dbt build` 只出
  14 个节点、无新列），等 `deploy-data` 部署新镜像后同一命令出 17 个节点。判据用「新模型/新列是否真的
  出现」，不要只看 `MATERIALIZE_OK`（本次 `staging` 就是单租户生产 schema，与是否 `LEMENG_SUBJECT_ORG`
  无关）。
