# 目标期封版不可变（定格）设计

> 2026-12-05。业务裁决：**封版必须不可变**（已关闭的目标期，看板数字不随提交更正/事实重述而变）。
> 状态：**已确认（方案 C），实施 PR #3152**（2026-12-05 业务裁决）。前置：`goals.goal_period.state/closed_at`、
> `POST /periods/:schemeKey/:period/close`（goals:manage）已存在；没有重开路由。

## 1. 问题

现状「关闭」只改状态，不改数据：`mart_goal_breakdown` 取**最新**提交、事实随采集/回填/口径重述变化
⇒ 已关闭期的看板数字仍会动。legacy 是 `close_target` 时落全量快照，之后不再变。

涉及三张喂给看板的活表：`mart_goal_breakdown`（含 4 张 level 表）、`mart_outbound_breakdown`、
`mart_wholesale_external_daily`（后续商品/品类板块的 mart 同样纳入）。

## 2. 方案对比

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| A 快照报表 | 关闭时把看板各面板的查询结果存 JSON，已关闭期读 JSON | 不动数据面 | 报表多一条「读 JSON」的渲染路径，绕开 `/query` 的授权/审计链；每加一个面板要改快照逻辑 |
| B as-of 重算 | 提交与事实都带生效时间，mart 按 `closed_at` as-of 重算 | 数据面单一 | 事实侧没有 as-of（回填/重述会覆盖历史）；要让全部事实可回放，是数量级更大的工程 |
| **C 冻结表 + 生效视图** | 关闭时把该期的 mart 行**复制**进冻结表；指标读「冻结 ∪ 未冻结期的活行」视图 | 指标 id、报表、授权链**零改动**；冻结是普通表，可审计、可重开；实现小 | 冻结表归平台管（非 dbt 生成物）；口径升级不传导到已封版期（这正是「定格」的定义） |
| D 不做 | 维持现状 | 0 成本 | 不满足裁决 |

**推荐 C**：改动最小、不破坏「报表只经 `/query`」的架构不变量，且与 legacy 的语义一致。

## 3. 设计（C）

### 3.1 存储（仓库 `staging` schema，平台迁移脚本建表）

每张活表一张冻结表，列 = 活表全列 + `frozen_at timestamptz` + `frozen_by text`，主键 = 活表粒度键。

- `goal_frozen_breakdown`（粒度：period, level, system_book, region_l1, region_name, branch_num）
- `goal_frozen_outbound_breakdown`（system_book, bizday, region_l1, region_name, branch_num）
- `goal_frozen_wholesale_daily`（system_book, bizday）

### 3.2 生效视图（dbt 模型，物化为 view）

活模型改名加 `_live` 后缀；原名变成**生效视图**：

```sql
-- mart_goal_breakdown_total（示例）
select * from {{ source('warehouse', 'goal_frozen_breakdown') }} where level = 'total'
union all
select * from {{ ref('mart_goal_breakdown_live') }}
 where level = 'total'
   and period not in (select distinct period from {{ source('warehouse', 'goal_frozen_breakdown') }})
```

⇒ **L1 指标表达式、报表模板、看板实例全部不用改**。dbt 日档照常重建活表，冻结表不动。

### 3.3 关闭流程（应用单元，`POST /periods/:schemeKey/:period/close`）

1. **先冻结再改状态**（失败就不关）：一个仓库事务里，对每张冻结表
   `delete where period = $1` → `insert … select *, now(), $by from <活表> where period = $1`（幂等）；
2. 写审计 `goals.period_freeze(org, scheme_key, period, frozen_by, frozen_at, rows jsonb)`；
3. 再 `update goal_period set state='closed', closed_at=now()`。

关闭后同一期再点关闭 = 重新定格（以当时的活表为准）并记审计——这是有意的「管理员显式重定格」，
不是静默覆盖。

### 3.4 重开（新增 `POST /periods/:schemeKey/:period/reopen`，goals:manage）

删除该期全部冻结行 + 审计 `period_unfreeze` + 状态回 `open`。重开后的期在下个物化周期恢复活数。

### 3.5 展示

- goals 控制台期列表：已关闭期显示「已定格 · 时间」；
- 看板标题不改（避免标题变化打断收藏链接）。

### 3.6 封版时机（运维约定，写进 runbook）

冻结的是「关闭那一刻活表里的数」。建议**次月 5 日之后**再关（零售 T-1、成本到得更晚；
审计上界是 T-3）。关早了会把不完整的数定格。

## 4. 不做 / 边界

- 不冻结对比段（上月同期等）以外的任何东西——它们读同一批生效视图，自然一致；
- 口径升级（改指标定义、重述历史）**不会**传导到已封版期；需要重算时先重开、再关；
- 冻结表不走 dbt（不是生成物）：由 `modules/goals` 迁移建表，列入备份范围。

## 5. 测试与验收

- 单测：关闭 = 三张冻结表行数 = 活表该期行数；重复关闭幂等；重开清空；审计可查；
- dbt：生效视图行数 = 冻结 + 未冻结期活行（逐期逐层）；冻结表存在前视图可建（空集）；
- 真机：对一个历史期（如 2026-10）关闭 → 改一条 forms 提交 / 触发一次物化 → 看板数字**不变**；
  重开 → 数字随活表；再关回。

## 6. 风险

- 冻结表与活表 schema 漂移（活表加列后冻结表缺列）⇒ 关闭事务里先校验列集一致，不一致**响亮失败**；
- 新增喂看板的 mart 时要登记进冻结清单（清单是代码常量，测试钉住「看板引用的每个 mart 都在清单里」）。
  **收敛器逐表判断**（2026-12-05 订正）：「已冻结的期」原先取各表并集——后登记的表（`mart_goal_category` 在
  2026-11 已封版之后才进清单）就永远计划不到，生效视图里它那个关闭期一直读活表 = 没封版。
  现在每张冻结表各自判断；后登记的表在下一次运行对已关闭的期**补冻一次**，审计 `detail._backfilled` 标出。
  补冻的是**当时**的活数，不是别的表定格那一刻的数（两者通常相等；不等时以补冻时的活表为准）。
