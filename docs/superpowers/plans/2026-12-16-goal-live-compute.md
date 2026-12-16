# 目标看板「现算」改造 实施计划

> 设计：`../specs/2026-12-16-goal-live-compute-design.md`（人裁 2026-12-16；后续四项裁决见设计 §9）。
> 三个 PR 串行的原计划已调整：Task 2（派生表搭车道）不做；Task 3（商品榜）改走「近两个月增量，搭小时车道」；新增 Task 5（面板新鲜度显示，#3245）。

## 全局约束

- 封版语义（D9）不动：生效视图对冻结期只出冻结行；`FROZEN_TABLES` 与收敛器不改。
- 现算视图的列名、列序、列类型必须与 `mart_goal_breakdown_live` 完全一致（生效视图 `union all` + 冻结表列集校验）。
- 改 `dbt/` 任意文件后重算 `deploy/data-plane.lock`。
- 每个 PR 合并前在执行器容器里用临时 dbt 工程按 `data.dbt_goals` 的真实选择器真跑一遍。
  ⚠️ 执行器容器一有数据单元部署就重建、`/tmp` 清空——临时工程放 `/app/dbt-target/gl-verify/`（持久卷），
  连接用的 env 片段放 `/tmp`（不落共享卷），验完两处都删。

## Wave 1

### Task 1: 主树现算（PR 1）

**Files**
- Create: `dbt/macros/goal_fresh.sql`、`dbt/models/goals/mart_goal_breakdown_skeleton.sql`、
  `dbt/models/goals/mart_goal_breakdown_fresh.sql`、
  `dbt/tests/goals/assert_mart_goal_breakdown_skeleton_grain_unique.sql`、
  `dbt/tests/goals/audit_mart_goal_breakdown_fresh_ties_to_facts.sql`、
  `dbt/tests/goals/assert_goal_breakdown_effective_partition.sql`
- Modify: `dbt/models/goals/mart_goal_breakdown.sql`（生效视图加现算支）、
  `dbt/models/goals/mart_goal_breakdown_{total,store,war_zone,region_l2}.sql`（表 → 视图）、
  `dbt/models/goals/mart_goal_breakdown_live.sql`（仅头注）、
  `dbt/tests/goals/audit_mart_goal_breakdown_daily_reference.sql`、`deploy/data-plane.lock`

- [x] 宏：`recent_period_key()` / `recent_period_start()` = 上月（上海时钟，编译期字面量）
- [x] 骨架表：目标四层行 ∪ 全部门店的无目标行（期末 as-of 归属）；期 = 目标期 ∪ 上月 ∪ 当月 ∪ 次月
- [x] 现算视图：骨架 ⨝ 事实现算（销售、配送、当天两列）⨝ `mart_goal_outbound`；期 ≥ 上月
- [x] 生效视图 = 冻结 ∪ 活表（未冻结且早于上月）∪ 现算（未冻结）
- [x] 四个层级表改视图
- [x] 测试：新增三条 + 改一条（见设计 §6）
- [x] 门禁：lock、`check-data-models`、`check-data-lanes`、scripts 单测
- [x] 执行器真跑：43 节点（22 模型 + 21 条测试）`PASS=43 WARN=0 ERROR=0 SKIP=0`
- [ ] 页面耗时与完成率核对（部署后，真机浏览器）

实施中订正（设计 §4.1 / §4.2 / §5 已同步）：

- 「当天」口径由「严格今天至今」改为「期内最新有数日」——配送的事实表 T-1 到数，严格口径会让
  开着的期「当日配送」整天为空。
- 现算视图的期键用月初日期（对接骨架 `first_day`）：事实行嵌套连接日历的写法计划成本过 `jit_above_cost`，
  每条查询多一次 PG JIT 编译（~186 ms vs ~46 ms）。
- 逐店对账测试只比近期的期：骨架里躺着全部目标期（最早 2026-07），不设下界会把旧期误判成丢行（首跑误红 1,789 行）。
- 每条读主树的查询 ~52 ms（原 ~0.6 ms），看板冷加载多 ~0.7–0.9 s——降回去的方案见设计 §8（待人裁）。

### Task 2: 派生表搭 outbound 车道（PR 2）——**不做（人裁 2026-12-16）**

实测 T-1 源数据 09:25–09:37 到，`data.dbt_goals` 09:40 就重建了派生表；搭小时车道只多 ~10 分钟新鲜度，
每小时多跑 ~70 秒。理由与数据见设计 §9.1。以下为原计划，留档。

**Files**
- Modify: `scripts/lemeng/data-lanes.json`（`nonretail_1h.derived.outbound`）、`scripts/lemeng/materialize.sh`
  （`mat_lane_select` 追加派生表；车道分支排除 `path:tests/goals`；车道水位只落 lemeng staging）、
  `scripts/check-data-lanes.mjs`（derived 三条闸）、`apps/server/src/scheduler/registry.ts`
  （outbound 车道解析域带 goals）、对应测试、`docs/superpowers/plans/2026-11-24-data-freshness-lanes-roadmap.md` §5/§6

- derived = `mart_goal_outbound`、`mart_outbound_breakdown_live`、`mart_wholesale_external_daily_live`、
      `mart_outbound_category`、`mart_goal_category_live`
- 闸：只收 table；恰好一个车道；增量上游 ∈ 本车道或更早车道
- 真机：等一轮 outbound 车道，核对五个派生表建成、水位没被 forms staging 污染

### Task 3: 商品榜——近两个月增量，搭小时车道（PR 3；人裁 2026-12-16：B，设计 §9.2）

- [x] 实测：原定的「视图现算」不可行（当月聚合首次 5.3 s、再跑 0.68 s；事实表 773 万行）
- [x] 人裁机制：B（A 视图 / C 不做 落选）
- [ ] 口径宏 `item_code_monthly(lower_bound)`；日档全史表改调宏（口径不变）
- [ ] 增量模型 `mart_item_code_month_open`（近两个月）+ 挂 `retail_derived` item_sale 块 + 路线图 §5/§6 台账
- [ ] 生效视图 `mart_item_code_monthly_effective`（`models/lemeng/views/`）；4 条 L1 改读它并声明 `sources`
- [ ] 测试：增量粒度 / 生效分区 / 增量与源事实逐月相等；月榜原有 6 条孤儿测试并入 `data.dbt_audit_goal`
- [ ] 执行器真跑：日档全量重建与线上逐月相等（已结束月）、增量首轮 + 第二轮、车道原样选择器、对账 job 原样选择器
- [ ] 部署后：先建生效视图，再跑 L1 物化；等一轮小时车道核对

### Task 4: 验收记录 + 记忆

- [ ] 验收文档（耗时对比、完成率对照）；更新记忆 `goal-dashboard-caliber-truth-map`、`goal-period-freeze-live`

### Task 5: 面板新鲜度显示（人裁 2026-12-16：做，设计 §9.3）

**Files**
- Modify: `dbt/semantics/l1_metrics.yml`（54 条目标看板指标补 `sources`）、
  `scripts/sync-data-semantics.test.ts`（声明对照表 + 无水位例外表）、`deploy/data-plane.lock`

- [x] 给主树销售 / 配送 / 出库金额 / 出库毛利四族 + 类别 / 供应链 / 外部批发声明湖资产
- [x] 目标值、纯日历指标、件② 达成率、商品榜保持不声明（没有如实可声明的水位）
- [x] 门禁：`check-data-models`、`check-semantics`、scripts 单测、typecheck
- [ ] 部署后跑一次 L1 物化（`--check` 先看变更行数），真机看页脚
