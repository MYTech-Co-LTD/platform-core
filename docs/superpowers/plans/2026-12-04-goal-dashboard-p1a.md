# 目标看板对齐 P1a 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把目标模型扩成 4 指标 × 4 层级，落地 `mart_goal_outbound` / `mart_goal_breakdown` 与 `total_*` / `store_*` L1 指标，并完成 legacy 目标回填与四指标对账；不出报表。

**Architecture:** 复用现有 goals/forms/dbt 生成器与 `fct_hq_outbound`/`fct_branch_indicator`/`fct_retail_sale`；新增两个派生 mart（不是新事实）与一套按 level 钉死的 L1 指标；legacy 目标通过 `forms.submit` 回填 v3 表单，逐期×指标×层级对账。

**Tech Stack:** dbt 1.9（pg_duckdb）、Node 脚本、PG、vitest。

## Global Constraints

- 不新建原始事实；`mart_goal_outbound` / `mart_goal_breakdown` 只做聚合。
- delivery/outbound_amt = 自有配送 + 批发客户为战区门店（`transfer_money` 已含）；
  **禁用** `lemeng:outbound:amount`。
- outbound_profit = 3120 配送毛利 + 64188 体系内批发毛利。
- 战区归属一律走 `region_asof_intervals` / `region_source_expr`，禁止最新快照。
- L1 指标按 level 用 `case when level=...` 钉死；P1a 只声明 `total_*` / `store_*`。
- `target_outbound` 继续读作 `target_delivery`；total 行维度键为空写 `__ALL__`。
- 改 `dbt/` 后必须重生成 `deploy/data-plane.lock`。

---

### Task 1: 表单 v3 契约与摊平投影

**Files:**
- Modify: `contracts/forms/data-plane/goal-monthly-store.json`
- Regenerate: `dbt/models/forms/data_plane/stg_forms_submission__goal_monthly_store.sql`
- Test: `scripts/gen-forms-data-projection.test.mjs`

**Interfaces:**
- Produces: 契约 `version: 3`，字段 `period / system_book / branch_num / level / region_l1 / region_name / target_sale / target_delivery / target_outbound_amt / target_outbound_profit`。
- Produces: 摊平模型列 `f_level / f_region_l1 / f_region_name / f_target_delivery / f_target_outbound_amt / f_target_outbound_profit`。

- [ ] **Step 1: 写契约 v3**

```json
{
  "form_def_id": "goal-monthly-store",
  "org": "shanhaiyiguo-org",
  "version": 3,
  "relationSlug": "goal_monthly_store",
  "columns": [
    { "field": "period", "column": "f_period", "kind": "string", "sql_type": "varchar" },
    { "field": "system_book", "column": "f_system_book", "kind": "string", "sql_type": "varchar" },
    { "field": "branch_num", "column": "f_branch_num", "kind": "string", "sql_type": "varchar" },
    { "field": "level", "column": "f_level", "kind": "string", "sql_type": "varchar" },
    { "field": "region_l1", "column": "f_region_l1", "kind": "string", "sql_type": "varchar" },
    { "field": "region_name", "column": "f_region_name", "kind": "string", "sql_type": "varchar" },
    { "field": "target_sale", "column": "f_target_sale", "kind": "number", "sql_type": "decimal(18,4)" },
    { "field": "target_delivery", "column": "f_target_delivery", "kind": "number", "sql_type": "decimal(18,4)" },
    { "field": "target_outbound_amt", "column": "f_target_outbound_amt", "kind": "number", "sql_type": "decimal(18,4)" },
    { "field": "target_outbound_profit", "column": "f_target_outbound_profit", "kind": "number", "sql_type": "decimal(18,4)" }
  ]
}
```

- [ ] **Step 2: 发布表单 v3 并重生成投影**

用 forms 现有发布通道把 `goal-monthly-store` 发到 v3（新增字段同上），然后：

```bash
DATABASE_URL=<平台库> node scripts/gen-forms-data-projection.mjs
DATABASE_URL=<平台库> node scripts/gen-forms-data-projection.mjs --check
```

Expected: 契约与 `stg_forms_submission__goal_monthly_store.sql` 含 6 个新列，`--check` exit 0。

- [ ] **Step 3: 提交**

```bash
git add contracts/forms/data-plane/goal-monthly-store.json dbt/models/forms/data_plane/stg_forms_submission__goal_monthly_store.sql
git commit -m "feat(forms): 目标表单 v3 契约与摊平投影（level/战区/4 指标）"
```

---

### Task 2: `mart_goal_outbound`（自有配送 + 战区门店批发）

**Files:**
- Create: `dbt/models/goals/mart_goal_outbound.sql`
- Create: `dbt/tests/goals/assert_mart_goal_outbound_grain_unique.sql`
- Create: `dbt/tests/goals/audit_mart_goal_outbound_conservation.sql`
- Modify: `dbt/models/goals/schema.yml`（若存在；否则新增列断言）

**Interfaces:**
- Produces: `mart_goal_outbound(period, system_book, region_l1, region_name, branch_num, delivery_amount, delivery_profit, wholesale_amount, wholesale_profit)`
- 规则：
  - 配送腿：`fct_hq_outbound` `domain='transfer' and system_book='3120'`；
  - 批发腿：`domain='wholesale'` 且 `dim_lemeng_client.client_kind='体系内门店'`，按客户归属门店/战区；
  - 战区：`{{ region_asof_intervals(ref('dim_lemeng_branch')) }}` 按 `bizday` as-of；
  - `outbound_amt = delivery_amount + wholesale_amount`；`outbound_profit = delivery_profit + wholesale_profit`。

- [ ] **Step 1: 写粒度/守恒测试**

```sql
-- assert_mart_goal_outbound_grain_unique.sql
select period, system_book, region_l1, region_name, branch_num, count(*)
from {{ ref('mart_goal_outbound') }}
group by 1,2,3,4,5 having count(*) > 1
```

```sql
-- audit_mart_goal_outbound_conservation.sql
-- 配送腿守恒：mart 的 3120 delivery_amount = fct_hq_outbound transfer 3120 同窗口
select
  (select sum(delivery_amount) from {{ ref('mart_goal_outbound') }}) as mart_delivery,
  (select sum(r_net) from {{ ref('fct_hq_outbound') }}
    where domain='transfer' and system_book='3120') as fact_delivery
having abs(mart_delivery - fact_delivery) > 1
```

- [ ] **Step 2: 跑测试确认失败**

Run: `dbt build -s mart_goal_outbound+ --vars '{...}'`（本地或执行器）
Expected: FAIL（模型不存在）。

- [ ] **Step 3: 写模型**

骨架：

```sql
with intervals as (
  {{ region_asof_intervals(ref('dim_lemeng_branch')) }}
),
delivery as (
  select
    to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
    f.system_book,
    i.region_l1,
    i.region_name,
    f.branch_num,
    sum(f.r_net)::numeric(20,4) as delivery_amount,
    sum(f.g_gross)::numeric(20,4) as delivery_profit
  from {{ ref('fct_hq_outbound') }} f
  join intervals i
    on i.system_book = f.system_book and i.branch_num = f.branch_num
   and f.bizday >= i.valid_from and (i.valid_to is null or f.bizday < i.valid_to)
  where f.domain = 'transfer' and f.system_book = '3120'
  group by 1,2,3,4,5
),
wholesale as (
  select
    to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
    dc.home_system_book as system_book,
    i.region_l1,
    i.region_name,
    dc.home_branch_num as branch_num,
    sum(f.r_net)::numeric(20,4) as wholesale_amount,
    sum(f.g_gross)::numeric(20,4) as wholesale_profit
  from {{ ref('fct_hq_outbound') }} f
  join {{ ref('dim_lemeng_client') }} dc
    on dc.system_book = f.system_book and dc.client_fid = f.client_fid
  join intervals i
    on i.system_book = dc.home_system_book and i.branch_num = dc.home_branch_num
   and f.bizday >= i.valid_from and (i.valid_to is null or f.bizday < i.valid_to)
  where f.domain = 'wholesale' and dc.client_kind = '体系内门店'
  group by 1,2,3,4,5
)
select
  coalesce(d.period, w.period) as period,
  coalesce(d.system_book, w.system_book) as system_book,
  coalesce(d.region_l1, w.region_l1) as region_l1,
  coalesce(d.region_name, w.region_name) as region_name,
  coalesce(d.branch_num, w.branch_num) as branch_num,
  coalesce(d.delivery_amount, 0) as delivery_amount,
  coalesce(d.delivery_profit, 0) as delivery_profit,
  coalesce(w.wholesale_amount, 0) as wholesale_amount,
  coalesce(w.wholesale_profit, 0) as wholesale_profit
from delivery d
full outer join wholesale w
  on d.period = w.period and d.system_book = w.system_book
 and d.region_l1 = w.region_l1 and d.region_name = w.region_name
 and d.branch_num = w.branch_num
```

- [ ] **Step 4: 跑测试确认通过**

Run: `dbt build -s mart_goal_outbound+`
Expected: PASS；守恒差 ≤ 1。

- [ ] **Step 5: 提交**

```bash
git add dbt/models/goals/mart_goal_outbound.sql dbt/tests/goals
git commit -m "feat(goals): mart_goal_outbound——自有配送+战区门店批发（as-of 战区）"
```

---

### Task 3: `mart_goal_breakdown`（4 指标 × 4 层级）

**Files:**
- Create: `dbt/models/goals/mart_goal_breakdown.sql`
- Modify: `dbt/semantics/goals.yml`（新增 breakdown 声明）
- Modify: `scripts/gen-goal-achievement.mjs`（新增 breakdown 生成函数）
- Create: `dbt/tests/goals/assert_mart_goal_breakdown_grain_unique.sql`
- Create: `dbt/tests/goals/audit_mart_goal_breakdown_conservation.sql`

**Interfaces:**
- Produces: `mart_goal_breakdown(period, level, system_book, region_l1, region_name, branch_num, sale_target, delivery_target, outbound_amt_target, outbound_profit_target, sale_actual, delivery_actual, outbound_amt_actual, outbound_profit_actual, days_elapsed, total_days, data_status)`
- level ∈ total / war_zone / region_l2 / store；空键 `__ALL__`。
- 目标来自 forms v3 提交；实际来自 `fct_retail_sale`、`fct_branch_indicator`、`mart_goal_outbound`。

- [ ] **Step 1: 写粒度/守恒测试**

```sql
select period, level, system_book, region_l1, region_name, branch_num, count(*)
from {{ ref('mart_goal_breakdown') }}
group by 1,2,3,4,5,6 having count(*) > 1
```

```sql
-- store 行实际之和 = total 行实际（容差 1）
select abs(sum(case when level='store' then sale_actual end)
          - sum(case when level='total' then sale_actual end)) as diff
from {{ ref('mart_goal_breakdown') }}
having diff > 1
```

- [ ] **Step 2: 扩 `goals.yml`**

新增一条 breakdown 声明（不改现有两条）：

```yaml
  - goal: shanhai:monthly_store_breakdown
    label: 门店月度经营目标（四指标四层级）
    metric_source: lemeng
    system_book: ALL
    org: shanhaiyiguo-org
    period: month
    dimensions: [system_book, region_l1, region_name, branch_num]
    target_source:
      form_def: goal-monthly-store
      period_field: period
      dimension_fields:
        system_book: system_book
        region_l1: region_l1
        region_name: region_name
        branch_num: branch_num
      value_fields:
        sale: target_sale
        delivery: target_delivery
        outbound_amt: target_outbound_amt
        outbound_profit: target_outbound_profit
    actuals:
      sale: lemeng:retail:net_sales
      delivery: lemeng:branch:transfer_money
      outbound_amt: lemeng:branch:transfer_money
      outbound_profit: lemeng:goal:outbound_profit
```

- [ ] **Step 3: 生成器新增 breakdown 函数**

在 `scripts/gen-goal-achievement.mjs` 增加：

```js
export function buildBreakdownSql(goal, l1) {
  // 1) 目标 CTE：forms v3 按 level 取；缺 level 的 v1/v2 提交按 store 处理
  // 2) actual CTE：sale/delivery/outbound_amt/outbound_profit 按 store 聚合
  // 3) 四段 UNION ALL：store / region_l2 / war_zone / total
  // 4) region 用 region_asof_intervals；total 键写 __ALL__
}
```

`buildAll` 对 `goal.breakdown === true` 的声明调用它，生成
`stg_goal_values__monthly_store_breakdown.sql` 与 `mart_goal_breakdown.sql`。

- [ ] **Step 4: 生成并跑测试**

```bash
node scripts/gen-goal-achievement.mjs
node scripts/gen-goal-achievement.mjs --check
dbt build -s mart_goal_breakdown+
```

Expected: 生成物与 committed 一致；粒度/守恒测试 PASS。

- [ ] **Step 5: 重生成 lock**

```bash
pnpm exec tsx scripts/lemeng/data-plane-lock.mjs
```

- [ ] **Step 6: 提交**

```bash
git add dbt/semantics/goals.yml dbt/models/goals scripts/gen-goal-achievement.mjs dbt/tests/goals deploy/data-plane.lock
git commit -m "feat(goals): mart_goal_breakdown——4 指标×4 层级（level 钉级）"
```

---

### Task 4: L1 指标 `total_*` / `store_*`

**Files:**
- Modify: `dbt/semantics/l1_metrics.yml`
- Test: `scripts/sync-data-semantics.test.ts`

**Interfaces:**
- 22 条指标（每级 11 条）：
  `sale_actual / delivery_actual / outbound_amt_actual / outbound_profit_actual`、
  `sale_target / delivery_target / outbound_amt_target / outbound_profit_target`、
  `sale_rate / delivery_rate / outbound_amt_rate / outbound_profit_rate`、
  `delivery_sale_ratio / outbound_margin / pace`。
- 命名：`lemeng:goal:monthly_store_breakdown_<level>_<metric>`；目标值用
  `lemeng:goal_target:monthly_store_breakdown_<level>_<metric>`。
- 表达式：`sum(case when level='<level>' then <col> end)`；比率用 `ratio`。

- [ ] **Step 1: 写声明**

以 `store` 为例（total 把 `level='store'` 换成 `'total'`）：

```yaml
  - name: 'lemeng:goal:monthly_store_breakdown_store_sale_actual'
    expression: 'sum(case when mart_goal_breakdown.level = ''store'' then mart_goal_breakdown.sale_actual end)'
    grain: [period, level, system_book, region_l1, region_name, branch_num]
    owner: data-platform
    tier: experimental
    source: lemeng
    freshness_sla_days: 2
```

- [ ] **Step 2: sync 与测试**

```bash
DATABASE_URL=<库> node scripts/sync-data-semantics.mjs
DATABASE_URL=<库> node scripts/sync-data-semantics.mjs --check
pnpm exec tsx scripts/check-data-models.mjs
```

Expected: `--check` 无漂移；22 条指标回读。

- [ ] **Step 3: 提交**

```bash
git add dbt/semantics/l1_metrics.yml
git commit -m "feat(data): 目标 breakdown total/store L1 指标（level 钉级）"
```

---

### Task 5: legacy 目标回填 forms v3

**Files:**
- Create: `scripts/migrate-legacy-goal-targets.mjs`
- Test: `scripts/migrate-legacy-goal-targets.test.mjs`

**Interfaces:**
- 读 `legacy.targets` / `legacy.target_metric_values`，按 `target_level/breakdown_level`
  映射 `level`，写 `forms.submit` 到 `goal-monthly-store` v3。
- 幂等：同一 `(period, level, system_book, region_l1, region_name, branch_num)` 重复跑不产生重复提交。
- 21 条 `breakdown_level` 为空的行进 `unmapped` 报告，不猜。

- [ ] **Step 1: 写测试**

```js
it('store 行映射 level=store，total 行映射 level=total，空 breakdown 进 unmapped', () => {
  expect(mapLevel({ target_level: 'total', breakdown_level: 'store' })).toBe('store')
  expect(mapLevel({ target_level: 'total', breakdown_level: '' })).toBe('unmapped')
})
```

- [ ] **Step 2: 实现**

```js
export function mapLevel(t) {
  if (t.breakdown_level === 'store') return 'store'
  if (t.breakdown_level === 'war_zone') return 'war_zone'
  if (t.breakdown_level === 'region_l2') return 'region_l2'
  if (t.target_level === 'total' && !t.breakdown_level) return 'total'
  return 'unmapped'
}
```

- [ ] **Step 3: 跑迁移与对账**

```bash
DATABASE_URL=<库> pnpm exec tsx scripts/migrate-legacy-goal-targets.mjs --apply
DATABASE_URL=<库> pnpm exec tsx scripts/migrate-legacy-goal-targets.mjs --check
```

Expected: 逐期×指标×层级 sum 与 legacy 一致；unmapped 清单可读。

- [ ] **Step 4: 提交**

```bash
git add scripts/migrate-legacy-goal-targets.mjs scripts/migrate-legacy-goal-targets.test.mjs
git commit -m "feat(goals): legacy 4 指标×4 层级目标回填 forms v3"
```

---

### Task 6: 四指标逐期对账

**Files:**
- Create: `scripts/recon-goal-metrics.mjs`
- Test: `scripts/recon-goal-metrics.test.mjs`
- Output: `docs/superpowers/plans/2026-12-04-goal-dashboard-p1a-acceptance.md`

**Interfaces:**
- 对每个关闭月：legacy 四指标 vs `mart_goal_breakdown` total 行，容差 0.1% 或 1 元；
- 输出 JSON + 人读表；差异超阈值 exit 1。

- [ ] **Step 1: 写对账脚本**

```js
// 伪代码骨架
for (const period of closedPeriods) {
  const legacy = await legacyActuals(period)   // SSH/只读查询结果或导出 CSV
  const platform = await platformActuals(period) // mart_goal_breakdown level='total'
  report.push(compare(period, legacy, platform))
}
```

- [ ] **Step 2: 跑 2026-11**

Expected:

| 指标 | legacy | platform | diff |
|---|---:|---:|---:|
| sale | 15,023,888.81 | 15,024,738.27 | +849.46 |
| delivery | 7,834,182.66 | 7,835,518.92 | +1,336.26 |
| outbound_amt | 7,834,182.66 | 7,835,518.92 | +1,336.26 |
| outbound_profit | 752,861.10 | 752,935.84 | +74.74 |

- [ ] **Step 3: 写验收记录**

把上表、对账命令、unmapped 清单、lock/sync 状态写入 acceptance 文档。

- [ ] **Step 4: 提交**

```bash
git add scripts/recon-goal-metrics.mjs scripts/recon-goal-metrics.test.mjs docs/superpowers/plans/2026-12-04-goal-dashboard-p1a-acceptance.md
git commit -m "test(goals): 四指标逐期对账（2026-11）"
```

---

## Self-Review

- **Spec coverage**：表单 v3（Task 1）、mart_goal_outbound（2）、breakdown（3）、L1（4）、legacy 回填（5）、对账（6）均有任务。
- **Placeholder scan**：无 TBD；SQL/JS 给出骨架与判据。
- **Type consistency**：`level` 值域、`region_l1/region_name` 列名、`__ALL__` 哨兵在三处一致。
