# 目标看板 P2：层级树下钻（hierarchy_table）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 P1b 的「战区门店」平表换成与 legacy 对齐的三级折叠树（战区 → 小区 → 门店，13 个度量列 + 窄屏行详情抽屉），新期零代码。

**Architecture:** 数据面给每层一个 level 视图并补 5 个新列（当日销售/当日配送/剩余日均目标×2/配销比目标）的 L1 指标；
应用面新增报表面板类型 `hierarchy_table`——**自取面板**（同 KPI/AI 文本）：每层 = 一次「按层 dims 服务端分组」的多度量宽表查询
（N 个度量 = N 条 `/query`，经 `/query/batch` 分片），层按需加载；树的拼装是纯函数；授权/掩码/审计与 `/query` 同链，零新查询路径。

**Tech Stack:** dbt 1.9.1 + pg_duckdb；zod（report-spec）；React + antd Table/Drawer；vitest（backend/console 两个 project）。

**Spec:** `docs/superpowers/specs/2026-12-04-goal-dashboard-p2-hierarchy-design.md`（#3122）。Issue：#3123。

## Global Constraints

- 每层 schema `.strict()`；白名单外的键一律 INVALID_SPEC；图型白名单是代码常量（加图型 = 改常量 + 渲染分支 + 测试，走 PR）。
- **不绕 `authorize()`**：层级表的每条查询都走现成的 `/query`（经 `/query/batch`），授权/掩码/审计/行数闸同一份。
- **客户端零算术**：列与列的合并是纯展示级外连接；比率由该层自己的 ratio 指标在服务端算（Σ分子/Σ分母），树内不做父子相加。
- **不新建事实表**：只加 level 视图与 L1 词表行；分析面只读湖（数据宪法 I1）。
- `/query/batch` 单次上限 = `QUERY_BATCH_MAX`（`modules/data/domain/report-batch.ts`，当前 12）；客户端按同一常量分片。
- 改 `dbt/` 后必须重生成 `deploy/data-plane.lock`；每个声明指标必须有 `dbt/tests/lemeng/audit_<指标>.sql`（门禁 ⑦）。
- `dbt/models/**` 禁止直接写 `current_date` / `Asia/Shanghai` 做日期运算，一律用 `dbt/macros/time_semantics.sql` 的宏。
- L1 指标 `label` 归一后（trim + 小写）全仓唯一（物化撞 `metrics_title_per_dept_uq`）。
- UI：先读 `DESIGN.md`——数据本身黑白灰，颜色只出现在「状态」（成功 `#0FA958` / 错误 `#E5484D`）；规则细节进 tooltip，不常驻版面；窄屏无横向滚动。
- 提交：Conventional Commits；feat 必须有 issue（#3123）；可见变更走 PR，squash 合并；CHANGELOG 不手写。
- **UI 交付前必须自己开浏览器验**（用户 2026-09-13 的明确要求；P1b 的教训：脚本验了接口、没走页面，漏了真缺陷）。

---

## 0. 对 spec 的订正（写码前先落文档，Task 4 执行）

真机与 legacy 源码复核（2026-12-04 晚）得到 4 条与 spec 初版不同的事实，实施以本节为准：

| # | spec 初版 | 复核事实 | 处置 |
|---|---|---|---|
| 1 | §5 抽屉：store 行配 `expandable`，经 `runDetailQuery` 查事实明细，需给 store 指标声明 drill | legacy 的「二级下钻抽屉」= `web/components/report-center/row-detail-drawer.tsx`：**移动端全字段 label-value sheet**，不做任何事实查询。对 breakdown 指标下钻到原子粒度 = 该行自身，无信息量 | 抽屉 = 窄屏行详情（纯呈现）；**不**声明 drill、**不**走 `runDetailQuery` |
| 2 | §6 「measures 8 列沿用」 vs §1「13 列」自相矛盾 | legacy 桌面 13 列 = 名称 + 12 个度量（`region-drill-table.tsx`） | 每层 13 个度量 = legacy 12 + 平台保留的「出库毛利」；「时间进度」不再作列（每期同值） |
| 3 | 未定义「当日」口径 | legacy：`latest_day = least(current_date, end_date)`（今天至今，实时视图） | 平台是**日档物化**（09:40），今天的行是半天的数 ⇒ 参考日 = 期内**最新完整日**（`least(期末, 昨天)` 且该日有行）。与 legacy 的差异写进列头 tooltip 与验收文档 |
| 4 | 每层查询进 `ReportView` 的统一 jobs 循环 | 层级表 3 层 × 13 = 39 条查询，一次全发既慢又没必要 | 层级表是**自取面板**；层按需加载（展开某层才查下一层） |

另：完成率着色沿用 L4 绝对达标（`colorSemantics:'target'` + `target: 1`）；相对进度三色是 spec §1 明示的 P3。

---

## File Structure

**PR A（数据面，可独立验收）**

| 文件 | 职责 |
|---|---|
| Modify `dbt/models/goals/mart_goal_breakdown.sql` | 加当日/剩余日均/参考日/剩余天数列 |
| Create `dbt/models/goals/mart_goal_breakdown_war_zone.sql`、`_region_l2.sql` | 每层一个 level 表（#3109 教训） |
| Modify `dbt/tests/goals/audit_mart_goal_breakdown_conservation.sql` | 逐层守恒（含新列） |
| Create `dbt/tests/goals/audit_mart_goal_breakdown_daily_reference.sql` | 当日参考日的边界判据 |
| Modify `dbt/semantics/l1_metrics.yml` | +31 条 breakdown 指标（战区 13 / 小区 13 / 门店 5） |
| Create `dbt/tests/lemeng/audit_lemeng__goal__*breakdown_{war_zone,region_l2}_*.sql` 等 31 个 | 门禁 ⑦ 的形状审计 |
| Create `scripts/goal-breakdown-metrics.test.ts` | 指标命名契约（id ↔ 层 ↔ 列）——#3099/#3104 两类笔误的结构性防线 |
| Modify `deploy/data-plane.lock` | 重生成 |

**PR B（应用面）**

| 文件 | 职责 |
|---|---|
| Modify `docs/superpowers/specs/2026-12-04-goal-dashboard-p2-hierarchy-design.md` | 落 §0 的订正 |
| Modify `modules/data/domain/report-spec.ts` | 新面板 schema + 写侧校验 |
| Modify `modules/data/domain/report-scope.ts` | 指标枚举（页门/发布门/渲染闸共用） |
| Modify `modules/data/domain/report-query.ts` | 层级表取数体装配 |
| Modify `modules/data/domain/report-facts.ts` | 层级表不进事实包 |
| Create `modules/data/domain/report-view-result.ts` | 从 `ReportView.tsx` 抽出 `PanelResult`/`okResultOf`/`mergeMeasureResults`（两个渲染方共用） |
| Create `modules/data/console/reports/hierarchy.ts` | 树拼装纯函数 |
| Create `modules/data/console/reports/HierarchyTable.tsx` | 层级表组件（自取 + 折叠 + 抽屉） |
| Modify `modules/data/console/reports/ReportView.tsx` | 接入自取面板 |
| Modify `modules/data/console/reports/LayoutEditorModal.tsx` | 图型中文名 |
| Modify `modules/data/domain/report-templates.ts` | 层级槽位 + `goal_dashboard_p1` 升级 |
| Create `docs/superpowers/plans/2026-12-04-goal-dashboard-p2-acceptance.md` | 真机验收记录 |

---

# PR A：数据面

### Task 1: breakdown mart 加当日/剩余日均列与两个 level 表

**Files:**
- Modify: `dbt/models/goals/mart_goal_breakdown.sql`
- Create: `dbt/models/goals/mart_goal_breakdown_war_zone.sql`
- Create: `dbt/models/goals/mart_goal_breakdown_region_l2.sql`
- Modify: `dbt/tests/goals/audit_mart_goal_breakdown_conservation.sql`
- Create: `dbt/tests/goals/audit_mart_goal_breakdown_daily_reference.sql`

**Interfaces:**
- Produces: `mart_goal_breakdown` 新列 `daily_sale_actual` / `daily_delivery_actual` / `remaining_daily_sale_target` / `remaining_daily_delivery_target`（numeric，可空）/ `remaining_days`（integer）/ `sale_data_day` / `delivery_data_day`（date，按期同值）；两张 level 表 `mart_goal_breakdown_war_zone`、`mart_goal_breakdown_region_l2`（列集与 mart 相同）。

- [ ] **Step 1: 写失败的 dbt 测试**

`dbt/tests/goals/audit_mart_goal_breakdown_conservation.sql` 整体替换为：

```sql
-- 守恒：各下级层的实际之和 = total 行实际（按 period，1 分容差）。
-- 目标类列**不**跨 total 断言：legacy 的 total 目标与门店目标之和本就不等（P1a 验收 §4-4）。
-- 当日两列逐层守恒的前提：同一期内参考日唯一（sale_day / delivery_day 按期取，不按店取）。
with s as (
    select period, level,
           sum(sale_actual) as sale, sum(delivery_actual) as delivery,
           sum(outbound_amt_actual) as outbound_amt, sum(outbound_profit_actual) as outbound_profit,
           sum(daily_sale_actual) as daily_sale, sum(daily_delivery_actual) as daily_delivery
    from {{ ref('mart_goal_breakdown') }}
    where level in ('store', 'region_l2', 'war_zone')
    group by 1, 2
),
t as (
    select period, sale_actual as sale, delivery_actual as delivery,
           outbound_amt_actual as outbound_amt, outbound_profit_actual as outbound_profit,
           daily_sale_actual as daily_sale, daily_delivery_actual as daily_delivery
    from {{ ref('mart_goal_breakdown') }} where level = 'total'
)
select s.period, s.level
from s join t on t.period = s.period
where abs(coalesce(s.sale, 0) - coalesce(t.sale, 0)) > 1
   or abs(coalesce(s.delivery, 0) - coalesce(t.delivery, 0)) > 1
   or abs(coalesce(s.outbound_amt, 0) - coalesce(t.outbound_amt, 0)) > 1
   or abs(coalesce(s.outbound_profit, 0) - coalesce(t.outbound_profit, 0)) > 1
   or abs(coalesce(s.daily_sale, 0) - coalesce(t.daily_sale, 0)) > 1
   or abs(coalesce(s.daily_delivery, 0) - coalesce(t.daily_delivery, 0)) > 1
```

Create `dbt/tests/goals/audit_mart_goal_breakdown_daily_reference.sql`:

```sql
-- 当日口径（P2）：参考日必须是期内的**完整日**——不晚于期末，且早于物化当天的「今天」；
-- 期内还没有任何完整日（月初第一天）⇒ 两列参考日与当日值都为空，不许伪造 0。
select b.period, b.sale_data_day, b.delivery_data_day
from {{ ref('mart_goal_breakdown') }} b
where b.level = 'total'
  and (
       (b.sale_data_day is not null and b.sale_data_day >= {{ shanghai_today() }})
    or (b.delivery_data_day is not null and b.delivery_data_day >= {{ shanghai_today() }})
    or (b.sale_data_day is null and b.daily_sale_actual is not null)
    or (b.delivery_data_day is null and b.daily_delivery_actual is not null)
    or (b.remaining_days is null or b.remaining_days < 1)
  )
```

- [ ] **Step 2: 跑测试确认失败**

Run（执行器容器内，环境与坑见记忆 `dbt-manual-verify-in-executor`）: `/opt/dbt-venv/bin/dbt test --select test_type:singular --project-dir /app/dbt --target-path /tmp/p2a --profiles-dir /tmp/dbt-profiles`
Expected: 两条新测试 ERROR（列不存在 / 测试文件引用的列缺失）

- [ ] **Step 3: 改 `calendar_days`，加参考日上界**

把 `calendar_days` 的 select 列表末尾（`period_end` 之后）追加一列：

```sql
        -- 当日口径（P2）：参考日上界 = 期末与「昨天」取小 ⇒ 开着的期取**昨天**（完整日），已结束的期取期末日。
        -- 不取今天：本 mart 是日档物化（data.dbt_goals，CST 09:40），今天的行是半天的数。
        least(
            ((period || '-01')::date + interval '1 month - 1 day')::date,
            {{ shanghai_days_ago(1) }}
        ) as latest_full_day
```

- [ ] **Step 4: 在 `delivery_store` 之后加当日四段 CTE 与日历派生量**

```sql
-- ── 当日口径（P2）：期内**最新完整日**的销售额 / 配送额 ───────────────────────────────
-- 参考日按**事实自己的到数**取（两张事实表水位不同步，各取各的「≤ latest_full_day 的最大有数日」）；
-- 期内所有行共用同一个参考日 ⇒ 各层合计自洽（Σ门店当日 = 战区当日）。当天没有行的门店当日为 NULL。
sale_day as (
    select to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period, max(f.bizday) as day
    from {{ ref('fct_retail_sale') }} f
    join calendar_days c
      on to_char(date_trunc('month', f.bizday), 'YYYY-MM') = c.period
     and f.bizday >= c.first_day
     and f.bizday <= c.latest_full_day
    group by 1
),

delivery_day as (
    select to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period, max(f.bizday) as day
    from {{ ref('fct_branch_indicator') }} f
    join calendar_days c
      on to_char(date_trunc('month', f.bizday), 'YYYY-MM') = c.period
     and f.bizday >= c.first_day
     and f.bizday <= c.latest_full_day
    group by 1
),

sale_store_daily as (
    select
        to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
        f.system_book,
        f.branch_num::varchar as branch_num,
        sum(f.net_amount)::numeric(20,4) as daily_sale_actual
    from {{ ref('fct_retail_sale') }} f
    join sale_day d
      on d.period = to_char(date_trunc('month', f.bizday), 'YYYY-MM')
     and d.day = f.bizday
    group by 1, 2, 3
),

delivery_store_daily as (
    select
        to_char(date_trunc('month', f.bizday), 'YYYY-MM') as period,
        f.system_book,
        f.branch_num::varchar as branch_num,
        sum(f.transfer_money)::numeric(20,4) as daily_delivery_actual
    from {{ ref('fct_branch_indicator') }} f
    join delivery_day d
      on d.period = to_char(date_trunc('month', f.bizday), 'YYYY-MM')
     and d.day = f.bizday
    group by 1, 2, 3
),

-- 日历派生量只算一次：已过天数与 final 里的 days_elapsed 同式；剩余天数下限 1（同 legacy 的 greatest(…, 1)）。
calendar_elapsed as (
    select
        c.*,
        greatest(least({{ shanghai_today() }}, c.last_day) - c.first_day + 1, 0) as elapsed_days,
        greatest(
            ((c.period || '-01')::date + interval '1 month - 1 day')::date - c.first_day + 1
            - greatest(least({{ shanghai_today() }}, c.last_day) - c.first_day + 1, 0),
            1
        ) as remaining_days
    from calendar_days c
),
```

- [ ] **Step 5: `actual_by_store` 改名并包一层**

把现有 `actual_by_store as (` 改名为 `actual_by_store_base as (`（CTE 体一字不动），在其后新增：

```sql
actual_by_store as (
    select
        base.period, base.system_book, base.branch_num,
        base.sale_actual, base.delivery_actual, base.outbound_amt_actual, base.outbound_profit_actual,
        sd.daily_sale_actual,
        dd.daily_delivery_actual
    from actual_by_store_base base
    left join sale_store_daily sd
      on sd.period = base.period and sd.system_book = base.system_book and sd.branch_num = base.branch_num
    left join delivery_store_daily dd
      on dd.period = base.period and dd.system_book = base.system_book and dd.branch_num = base.branch_num
),
```

- [ ] **Step 6: 把两列带过归属与各层聚合**

- `actual_attributed` 的两个分支：select 列表各追加 `a.daily_sale_actual, a.daily_delivery_actual`。
- `actual_levels` 的四个分支：select 列表各追加 `sum(daily_sale_actual) as daily_sale_actual, sum(daily_delivery_actual) as daily_delivery_actual`。

- [ ] **Step 7: `final` 输出新列**

把 `final` 里的 `left join calendar_days c on c.period = coalesce(t.period, a.period)` 改为：

```sql
    left join calendar_elapsed c on c.period = coalesce(t.period, a.period)
    left join sale_day sday on sday.period = coalesce(t.period, a.period)
    left join delivery_day dday on dday.period = coalesce(t.period, a.period)
```

select 列表在 `a.outbound_profit_actual,` 之后插入：

```sql
        a.daily_sale_actual,
        a.daily_delivery_actual,
        sday.day as sale_data_day,
        dday.day as delivery_data_day,
        c.remaining_days,
        -- 剩余日均目标 = (目标 − 实际) / 剩余天数；没有目标行 ⇒ NULL（不把缺失当 0 算出负数）。
        case when t.target_sale is null then null
             else (t.target_sale - coalesce(a.sale_actual, 0)) / c.remaining_days
        end as remaining_daily_sale_target,
        case when t.target_delivery is null then null
             else (t.target_delivery - coalesce(a.delivery_actual, 0)) / c.remaining_days
        end as remaining_daily_delivery_target,
```

- [ ] **Step 8: 两张 level 表**

`dbt/models/goals/mart_goal_breakdown_war_zone.sql`:

```sql
{{ config(materialized='table') }}
-- 只含 war_zone 层级：层级表（P2）的战区层按本表分组，比率聚合不会把其它层的行带进来（#3109）。
select * from {{ ref('mart_goal_breakdown') }} where level = 'war_zone'
```

`dbt/models/goals/mart_goal_breakdown_region_l2.sql`:

```sql
{{ config(materialized='table') }}
-- 只含 region_l2 层级：层级表（P2）的小区层按本表分组（同 #3109 的每层一表）。
select * from {{ ref('mart_goal_breakdown') }} where level = 'region_l2'
```

- [ ] **Step 9: 执行器里真跑 goals 域 + 测试**

Run: 物化 `path:models/goals`（`MATERIALIZE_SCOPE=tables MATERIALIZE_TABLES_DOMAIN=lemeng,goals`，后台 + 落文件），再跑 Step 2 的 `dbt test`。
Expected: `PASS` 全绿（原 4 条 + 新 1 条）；`select period, level, count(*) … group by 1,2` 行数不变（2026-12：store 239 / region_l2 32 / war_zone 12 / total 1）。

- [ ] **Step 10: 重生成 lock 并提交**

```bash
pnpm exec tsx scripts/lemeng/data-plane-lock.mjs
pnpm exec tsx scripts/check-data-models.mjs
git add dbt/models/goals dbt/tests/goals deploy/data-plane.lock
git commit -m "feat(goals): breakdown 加当日/剩余日均列与战区/小区 level 表 (#3123)"
```

---

### Task 2: L1 词表补 31 条指标 + 形状审计 + 命名契约测试

**Files:**
- Modify: `dbt/semantics/l1_metrics.yml`（文件末尾的 breakdown 区之后追加）
- Create: `dbt/tests/lemeng/audit_lemeng__goal__*`（31 个）
- Create: `scripts/goal-breakdown-metrics.test.ts`
- Modify: `deploy/data-plane.lock`

**Interfaces:**
- Consumes: Task 1 的列与 level 表。
- Produces: 指标 id 规则 `lemeng:{goal|goal_target}:monthly_store_breakdown_{level}_{suffix}`，对照表见下；Task 8 的模板值按键引用。

- [ ] **Step 1: 写失败的契约测试**

Create `scripts/goal-breakdown-metrics.test.ts`:

```ts
// goal-breakdown-metrics.test.ts — 目标层级树 L1 指标的**命名契约**（issue #3123）。
//
// 为什么需要：P1a 的 30 条 breakdown 指标是手写的，真机上连续踩了两类笔误——
// 目标值指标写错命名空间（#3099 UNKNOWN_PANEL_METRIC）、比率分子引用了不存在的列名
// （#3104 `sale_target` 应为 `target_sale`）。P2 再加 31 条同族指标 ⇒ 用一张对照表把
// 「id ↔ 层 ↔ 关系 ↔ 列」钉死，笔误在 CI 就红，而不是等到发布看板时才炸。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const yml = parse(readFileSync(fileURLToPath(new URL('../dbt/semantics/l1_metrics.yml', import.meta.url)), 'utf8')) as {
  metrics: Array<{ name: string; label?: string; expression?: string; ratio?: { numerator: string; denominator: string }; grain?: string[] }>
}
const byId = new Map(yml.metrics.map((m) => [m.name, m]))

const LEVELS = ['war_zone', 'region_l2', 'store'] as const

/** 层级树每层的 13 个度量列：键 → (id 后缀, 命名空间, 列或比率)。 */
const MEASURES: ReadonlyArray<readonly [string, string, 'goal' | 'goal_target', 'expr' | 'ratio', string, string]> = [
  ['sale_target', 'sale', 'goal_target', 'expr', 'target_sale', ''],
  ['sale_actual', 'sale_actual', 'goal', 'expr', 'sale_actual', ''],
  ['sale_rate', 'sale_rate', 'goal', 'ratio', 'sale_actual', 'target_sale'],
  ['delivery_target', 'delivery', 'goal_target', 'expr', 'target_delivery', ''],
  ['delivery_actual', 'delivery_actual', 'goal', 'expr', 'delivery_actual', ''],
  ['delivery_rate', 'delivery_rate', 'goal', 'ratio', 'delivery_actual', 'target_delivery'],
  ['daily_sale', 'daily_sale_actual', 'goal', 'expr', 'daily_sale_actual', ''],
  ['daily_delivery', 'daily_delivery_actual', 'goal', 'expr', 'daily_delivery_actual', ''],
  ['remaining_daily_sale_target', 'remaining_daily_sale_target', 'goal', 'expr', 'remaining_daily_sale_target', ''],
  ['remaining_daily_delivery_target', 'remaining_daily_delivery_target', 'goal', 'expr', 'remaining_daily_delivery_target', ''],
  ['delivery_sale_ratio_target', 'delivery_sale_ratio_target', 'goal', 'ratio', 'target_delivery', 'target_sale'],
  ['delivery_sale_ratio', 'delivery_sale_ratio', 'goal', 'ratio', 'delivery_actual', 'sale_actual'],
  ['outbound_profit', 'outbound_profit_actual', 'goal', 'expr', 'outbound_profit_actual', ''],
]

describe('目标层级树 L1 指标命名契约', () => {
  for (const level of LEVELS) {
    it(`${level}：13 个度量列的指标都存在，且指向本层 level 表的列`, () => {
      for (const [key, suffix, ns, kind, a, b] of MEASURES) {
        const id = `lemeng:${ns}:monthly_store_breakdown_${level}_${suffix}`
        const m = byId.get(id)
        expect(m, `${level}/${key} 缺指标 ${id}`).toBeDefined()
        const rel = `mart_goal_breakdown_${level}`
        if (kind === 'expr') {
          expect(m?.expression, `${id} expression`).toBe(`sum(${rel}.${a})`)
        } else {
          expect(m?.ratio?.numerator, `${id} numerator`).toBe(`sum(${rel}.${a})`)
          expect(m?.ratio?.denominator, `${id} denominator`).toBe(`sum(${rel}.${b})`)
        }
        expect(m?.grain, `${id} grain`).toEqual([
          'period', 'bizday', 'level', 'system_book', 'region_l1', 'region_name', 'branch_num',
        ])
      }
    })
  }

  it('★ label 归一后全仓唯一（物化撞 metrics_title_per_dept_uq）', () => {
    const labels = yml.metrics.map((m) => (m.label ?? '').trim().toLowerCase()).filter((l) => l !== '')
    const dup = labels.filter((l, i) => labels.indexOf(l) !== i)
    expect([...new Set(dup)]).toEqual([])
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm exec vitest run scripts/goal-breakdown-metrics.test.ts`
Expected: FAIL（战区/小区两层缺 12 条指标；门店层缺 5 条新列指标）

- [ ] **Step 3: 追加 31 条指标**

在 `l1_metrics.yml` 末尾（`…breakdown_store_pace` 条目之后）追加。条目形状逐字照现有 breakdown 条目
（`expression` 或 `ratio`；grain 七列；`tier: experimental`；`freshness_sla_days: 2`）。完整 YAML 由下面这段
**一次性**脚本从 Step 1 的对照表生成（输出提交进仓；不是常驻生成器——现有 30 条仍是手写维护）：

```bash
node --input-type=module - > /tmp/p2-l1.yml <<'GENEOF'
// 一次性生成 P2 新增的 breakdown 指标条目（输出提交进仓；P1a 的 30 条仍是手写维护）。
const LEVELS = [['war_zone', '战区'], ['region_l2', '小区'], ['store', '门店']]
// [id 后缀, 命名空间, expr|ratio, 列或分子, 分母, 中文名, 单位, 口径说明]
const M = [
  ['sale', 'goal_target', 'expr', 'target_sale', '', '销售目标', '元', '计划值（不是实际）'],
  ['sale_actual', 'goal', 'expr', 'sale_actual', '', '销售实际', '元', '零售净额'],
  ['sale_rate', 'goal', 'ratio', 'sale_actual', 'target_sale', '销售完成率', '%', 'Σ销售实际 / Σ销售目标'],
  ['delivery', 'goal_target', 'expr', 'target_delivery', '', '配送目标', '元', '计划值（不是实际）'],
  ['delivery_actual', 'goal', 'expr', 'delivery_actual', '', '配送实际', '元', '门店配送额'],
  ['delivery_rate', 'goal', 'ratio', 'delivery_actual', 'target_delivery', '配送完成率', '%', 'Σ配送实际 / Σ配送目标'],
  ['daily_sale_actual', 'goal', 'expr', 'daily_sale_actual', '', '当日销售', '元', '期内最新完整数据日的销售额'],
  ['daily_delivery_actual', 'goal', 'expr', 'daily_delivery_actual', '', '当日配送', '元', '期内最新完整数据日的配送额'],
  ['remaining_daily_sale_target', 'goal', 'expr', 'remaining_daily_sale_target', '', '剩余日均销售目标', '元', '（销售目标 − 销售实际）÷ 剩余天数'],
  ['remaining_daily_delivery_target', 'goal', 'expr', 'remaining_daily_delivery_target', '', '剩余日均配送目标', '元', '（配送目标 − 配送实际）÷ 剩余天数'],
  ['delivery_sale_ratio_target', 'goal', 'ratio', 'target_delivery', 'target_sale', '配销比目标', '%', 'Σ配送目标 / Σ销售目标'],
  ['delivery_sale_ratio', 'goal', 'ratio', 'delivery_actual', 'sale_actual', '配销比', '%', 'Σ配送实际 / Σ销售实际'],
  ['outbound_profit_actual', 'goal', 'expr', 'outbound_profit_actual', '', '出库毛利', '元', '自有配送毛利 + 体系内批发毛利'],
]
// P1a 已有的 store 条目（不重复生成）：2 个目标值 + 6 个实际/比率。
const EXISTING = new Set([
  'goal_target:store_sale', 'goal_target:store_delivery',
  'goal:store_sale_actual', 'goal:store_sale_rate', 'goal:store_delivery_actual', 'goal:store_delivery_rate',
  'goal:store_delivery_sale_ratio', 'goal:store_outbound_profit_actual',
])
const out = [
  '',
  '  # ── 目标层级树（P2，issue #3123）：战区 / 小区 / 门店三层 × 13 个度量列 ──',
  '  # 与 total/store 两族同一形状；每层读自己的 level 表（#3109）。「当日」= 期内最新完整日（mart 头注）。',
]
for (const [level, zh] of LEVELS) {
  for (const [suffix, ns, kind, a, b, name, unit, note] of M) {
    if (EXISTING.has(`${ns}:${level}_${suffix}`)) continue
    const rel = `mart_goal_breakdown_${level}`
    const body = kind === 'expr'
      ? `    expression: 'sum(${rel}.${a})'\n`
      : `    ratio:\n      numerator: 'sum(${rel}.${a})'\n      denominator: 'sum(${rel}.${b})'\n`
    out.push(
      `\n  - name: 'lemeng:${ns}:monthly_store_breakdown_${level}_${suffix}'\n` +
      `    label: ${name}（${zh}）\n    unit: ${unit}\n` +
      `    definition: >-\n      ${zh}级${name}（${note}）；按 level 钉级，跨级求和不会双计。\n` +
      body +
      `    grain: [period, bizday, level, system_book, region_l1, region_name, branch_num]\n` +
      `    owner: data-platform\n    tier: experimental\n    source: lemeng\n    freshness_sla_days: 2\n`,
    )
  }
}
console.log(out.join(''))
GENEOF
grep -c "^  - name: 'lemeng:goal" /tmp/p2-l1.yml     # 31
cat /tmp/p2-l1.yml >> dbt/semantics/l1_metrics.yml
```


生成后逐条目人工过目 definition 文案（比率条目的分子/分母说明由列名拼接，读起来别扭的手改——文案不进机检）。

- [ ] **Step 4: 31 个形状审计文件（门禁 ⑦）**

```bash
node --input-type=module - <<'EOF'
import { writeFileSync } from 'node:fs'
const LEVELS = [['war_zone', '战区'], ['region_l2', '小区'], ['store', '门店']]
const COLS = {
  goal_target: [['sale', 'target_sale'], ['delivery', 'target_delivery']],
  goal: [
    ['sale_actual', 'sale_actual'], ['sale_rate', 'sale_actual'], ['delivery_actual', 'delivery_actual'],
    ['delivery_rate', 'delivery_actual'], ['daily_sale_actual', 'daily_sale_actual'],
    ['daily_delivery_actual', 'daily_delivery_actual'], ['remaining_daily_sale_target', 'remaining_daily_sale_target'],
    ['remaining_daily_delivery_target', 'remaining_daily_delivery_target'], ['delivery_sale_ratio_target', 'target_delivery'],
    ['delivery_sale_ratio', 'delivery_actual'], ['outbound_profit_actual', 'outbound_profit_actual'],
  ],
}
const EXISTING = new Set([
  'lemeng:goal:monthly_store_breakdown_store_sale_actual', 'lemeng:goal:monthly_store_breakdown_store_sale_rate',
  'lemeng:goal:monthly_store_breakdown_store_delivery_actual', 'lemeng:goal:monthly_store_breakdown_store_delivery_rate',
  'lemeng:goal:monthly_store_breakdown_store_delivery_sale_ratio', 'lemeng:goal:monthly_store_breakdown_store_outbound_profit_actual',
  'lemeng:goal_target:monthly_store_breakdown_store_sale', 'lemeng:goal_target:monthly_store_breakdown_store_delivery',
])
let n = 0
for (const [level, zh] of LEVELS) {
  for (const [ns, list] of Object.entries(COLS)) {
    for (const [suffix, col] of list) {
      const id = `lemeng:${ns}:monthly_store_breakdown_${level}_${suffix}`
      if (EXISTING.has(id)) continue
      const file = `dbt/tests/lemeng/audit_${id.replace(/:/g, '__')}.sql`
      writeFileSync(file, `-- P2 shape audit（${level}/${col}）：数值对账见 P2 验收文档。\nselect 1\nwhere not exists (\n    select 1 from {{ ref('mart_goal_breakdown_${level}') }}\n    where ${col} is not null\n)\n`)
      n++
    }
  }
}
console.log('written', n)
EOF
```

Expected: `written 31`。

- [ ] **Step 5: 静态门禁全绿**

```bash
pnpm exec vitest run scripts/goal-breakdown-metrics.test.ts   # PASS
pnpm exec tsx scripts/check-data-models.mjs                    # OK（含门禁 ⑦：31 个新审计）
pnpm exec tsx scripts/check-semantics.mjs
pnpm exec tsx scripts/lemeng/data-plane-lock.mjs               # dbt/ 变了 ⇒ 重算 lock
pnpm exec tsx scripts/check-data-plane-lock.mjs
```

- [ ] **Step 6: 提交**

```bash
git add dbt/semantics/l1_metrics.yml dbt/tests/lemeng scripts/goal-breakdown-metrics.test.ts deploy/data-plane.lock
git commit -m "feat(goals): 层级树 L1 指标 31 条 + 命名契约测试 (#3123)"
```

---

### Task 3: PR A 真机（物化 / 对账 / 词表物化）

**Files:** 无代码改动；结果写入 Task 9 的验收文档 §1–§2。

- [ ] **Step 1: 合并 PR A，等 `deploy-data` 绿**

- [ ] **Step 2: 数据面机投递 `/opt` 并确认无漂移**（部署绿 ≠ 投递了，见记忆 `materialize-sh-delivered-via-lock-to-opt`）

在数据面机（openship exec，scheduler 或 executor 容器）：`sh /opt/lemeng-sync.sh <main 全 SHA>`，回读 `SYNC_OK n/n`。

- [ ] **Step 3: 物化 goals 域并跑测试**（Task 1 Step 9 的两条命令在生产重跑一遍）
Expected: 测试全 PASS；`select period, level, count(*) from mart_goal_breakdown where period='2026-12' group by 1,2` = 239/32/12/1。

- [ ] **Step 4: L1 词表物化**

应用单元 server 容器内：`cd /app && pnpm exec tsx scripts/sync-data-semantics.mjs`，随后带 `--check`。
Expected: 新增 31 条；`--check` exit 0（无漂移）；`select count(*) from data.metrics where id like '%breakdown%'` = 61。

- [ ] **Step 5: 新列数值对账（只读，记入验收文档）**

在应用单元 server 容器用 node + pg 连 `DATA_WAREHOUSE_URL`（`createRequire('/app/modules/data/package.json')('pg')`）跑：

```sql
-- ① 当日合计自洽：total 行当日 = Σ 门店当日
select period, level, round(sum(daily_sale_actual)) ds, round(sum(daily_delivery_actual)) dd,
       min(sale_data_day) sday, min(delivery_data_day) dday, min(remaining_days) rd
from mart_goal_breakdown where period >= '2026-11' group by 1, 2 order by 1, 2;
-- ② 参考日与事实最大日一致（取 total 行）
select b.period, b.sale_data_day, f.max_day
from mart_goal_breakdown b
join (select to_char(date_trunc('month', bizday), 'YYYY-MM') p, max(bizday) max_day
      from fct_retail_sale where bizday < (now() at time zone 'Asia/Shanghai')::date group by 1) f on f.p = b.period
where b.level = 'total' and b.period >= '2026-11';
-- ③ 剩余日均目标：抽一家门店手算 (target_sale − sale_actual) / remaining_days
select branch_num, target_sale, sale_actual, remaining_days,
       round((target_sale - sale_actual) / remaining_days, 2) expect, round(remaining_daily_sale_target, 2) got
from mart_goal_breakdown where period = '2026-12' and level = 'store' and branch_num = '1';
```

Expected: ① 三层 ds/dd 相等且 = total；② `sale_data_day = max_day`；③ `expect = got`。

---

# PR B：应用面

### Task 4: 落 spec 订正

**Files:** Modify `docs/superpowers/specs/2026-12-04-goal-dashboard-p2-hierarchy-design.md`

- [ ] **Step 1:** 在 spec 顶部「## 1. 目标与不做什么」之前插入「## 0. 订正（2026-12-04 晚）」小节，正文 = 本计划 §0 的表格与两行说明。
- [ ] **Step 2:** §4 的代码块替换为 Task 5 Step 3 的最终 schema；§5 整节替换为：「窄屏行详情抽屉（纯呈现）：只显示 `mobileMeasures` 指定的列，行末『详情』打开抽屉看全部度量；不声明 drill、不走 `runDetailQuery`（理由见 §0-1）」；§6 的「measures 8 列沿用」改为「每层 13 列」。
- [ ] **Step 3:** `git add docs/superpowers/specs/2026-12-04-goal-dashboard-p2-hierarchy-design.md && git commit -m "docs(goals): P2 spec 订正（抽屉/13 列/当日口径/按层加载）(#3123)"`

---

### Task 5: report-spec 新面板 + 写侧校验 + 页门枚举

**Files:**
- Modify: `modules/data/domain/report-spec.ts`
- Modify: `modules/data/domain/report-scope.ts`
- Modify: `modules/data/domain/report-query.ts`
- Modify: `modules/data/domain/report-facts.ts`
- Test: `modules/data/domain/report-spec.test.ts`、`report-scope.test.ts`、`report-query.test.ts`

**Interfaces:**
- Produces: `CHART_TYPES` 含 `'hierarchy_table'`；`HIERARCHY_LEVELS`、`MAX_LEVEL_MEASURES`；类型 `HierarchyTablePanel`、`HierarchyLevel`；
  `metricIdsOf(层级面板)` = 各层全部度量 id；`hierarchyLevelBodiesOf(panel, levelIndex, args)` → `Array<{ body; measure }>`。

- [ ] **Step 1: 写失败的 schema 测试**

在 `report-spec.test.ts` 末尾追加：

```ts
describe('层级表 hierarchy_table（P2，#3123）', () => {
  const lv = (level: string, dims: string[], m: (s: string) => string) => ({
    level, dims,
    measures: [
      { metricId: m('sale_actual'), label: '销售金额', format: 'currency' as const },
      { metricId: m('sale_rate'), label: '销售完成率', format: 'percent' as const, target: 1, colorSemantics: 'target' as const },
    ],
  })
  const tree = (levels: unknown[]) => ({
    panels: [{ chart: 'hierarchy_table', title: '门店战区', args: {}, levels }],
  })
  const issueCodes = (input: unknown): string[] => {
    const parsed = ReportSpecSchema.safeParse(input)
    return parsed.success ? [] : [...new Set(parsed.error.issues.map((i) => i.message))]
  }

  it('★ 合法三层树通过；层维度逐层变细、列形状逐层一致', () => {
    const spec = tree([
      lv('war_zone', ['region_l1'], (s) => `wz:${s}`),
      lv('region_l2', ['region_l1', 'region_name'], (s) => `rl:${s}`),
      lv('store', ['region_l1', 'region_name', 'system_book', 'branch_num'], (s) => `st:${s}`),
    ])
    expect(parseReportSpec(spec).ok).toBe(true)
    expect(CHART_TYPES).toContain('hierarchy_table')
  })

  it('★ 写侧 fail-closed：层重复 / 层序倒置 / 子层缺父层维度 / 列形状不一致 / 缺 label / 排序列越界', () => {
    expect(issueCodes(tree([lv('war_zone', ['region_l1'], (s) => s), lv('war_zone', ['region_l1'], (s) => s)]))).toContain('HIERARCHY_LEVEL_UNIQUE')
    expect(issueCodes(tree([lv('store', ['branch_num'], (s) => s), lv('war_zone', ['branch_num'], (s) => s)]))).toContain('HIERARCHY_LEVEL_ORDER')
    expect(issueCodes(tree([
      lv('war_zone', ['region_l1', 'system_book'], (s) => s),
      lv('region_l2', ['region_l1', 'region_name'], (s) => s),
    ]))).toContain('HIERARCHY_DIMS_PREFIX')
    expect(issueCodes(tree([
      lv('war_zone', ['region_l1'], (s) => s),
      { ...lv('region_l2', ['region_l1', 'region_name'], (s) => s), measures: [lv('x', ['x'], (s) => s).measures[0]!] },
    ]))).toContain('HIERARCHY_MEASURE_SHAPE')
    expect(issueCodes(tree([
      lv('war_zone', ['region_l1'], (s) => s),
      { ...lv('region_l2', ['region_l1', 'region_name'], (s) => s), measures: [{ metricId: 'a' }, { metricId: 'b', label: '完成率', format: 'percent' as const }] },
    ]))).toContain('HIERARCHY_MEASURE_LABEL_REQUIRED')
    expect(issueCodes(tree([
      { ...lv('war_zone', ['region_l1'], (s) => s), sortBy: 5 },
      lv('region_l2', ['region_l1', 'region_name'], (s) => s),
    ]))).toContain('HIERARCHY_SORT_MEASURE_RANGE')
  })

  it('层数 1 或 5、白名单外的键 ⇒ INVALID_SPEC', () => {
    expect(parseReportSpec(tree([lv('war_zone', ['region_l1'], (s) => s)])).ok).toBe(false)
    const five = Array.from({ length: 5 }, (_, i) => lv('total', [`d${i}`], (s) => s))
    expect(parseReportSpec(tree(five)).ok).toBe(false)
    expect(parseReportSpec({ panels: [{ ...tree([lv('war_zone', ['region_l1'], (s) => s), lv('store', ['region_l1', 'branch_num'], (s) => s)]).panels[0], selectSql: 'select 1' }] }).ok).toBe(false)
  })
})
```

文件头 import 改为 `import { parseReportInput, parseReportSpec, ReportSpecSchema, CHART_TYPES, MAX_PANELS, MAX_TEXT } from './report-spec'`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm exec vitest run domain/report-spec.test.ts -t hierarchy`（cwd `modules/data`）
Expected: FAIL（`hierarchy_table` 不在图型白名单）

- [ ] **Step 3: schema**

`report-spec.ts`：

```ts
export const CHART_TYPES = ['line', 'bar', 'table', 'cross_table', 'waterfall', 'bullet', 'sparkline', 'kpi', 'text', 'ai_text', 'hierarchy_table'] as const
/** 层级表（P2）单层的度量列上限：13 列 = legacy 12 列 + 出库毛利，留少量余量。 */
export const MAX_LEVEL_MEASURES = 16
/** 层级表的层名闭集（自上而下由粗到细）。 */
export const HIERARCHY_LEVELS = ['total', 'war_zone', 'region_l2', 'store'] as const
```

在 `TablePanel` 定义之后、`KpiPanel` 之前加：

```ts
/**
 * 层级表（P2，spec 2026-12-04-goal-dashboard-p2-hierarchy-design.md）：一张可折叠的树，
 * 每层是「按本层 dims 服务端分组」的多度量宽表（N 个度量 = N 条 /query，授权/审计同链）。
 * 树的拼装是纯展示（维度值相等即父子），**不做任何算术**：比率列来自本层自己的 ratio 指标。
 */
const HierarchyLevel = z.object({
  level: z.enum(HIERARCHY_LEVELS),
  /** 本层分组维（必须 ⊆ 本层指标的 grain）。子层必须包含父层的全部维度（父子按它们匹配）。 */
  dims: z.array(z.string().min(1).max(64)).min(1).max(MAX_DIMS),
  measures: z.array(TableMeasure).min(1).max(MAX_LEVEL_MEASURES),
  /** 同级排序：按该度量列降序（下标；缺省保持服务端顺序）。 */
  sortBy: z.number().int().min(0).max(MAX_LEVEL_MEASURES - 1).optional(),
  /** 窄屏只显示的度量列下标（其余列进行详情抽屉）。 */
  mobileMeasures: z.array(z.number().int().min(0).max(MAX_LEVEL_MEASURES - 1)).min(1).max(4).optional(),
}).strict()

const HierarchyTablePanel = z.object({
  chart: z.literal('hierarchy_table'),
  title: z.string().trim().min(1).max(120),
  args: ArgsSchema,
  span: z.number().int().min(1).max(24).default(24),
  timeScoped: z.boolean().default(true),
  page: z.number().int().min(1).max(MAX_PAGES).optional(),
  /** 自上而下的树层（2–4 层，由粗到细）。 */
  levels: z.array(HierarchyLevel).min(2).max(4),
}).strict()
```

`discriminatedUnion('chart', […])` 里追加 `HierarchyTablePanel`。类型导出追加：

```ts
export type HierarchyTablePanel = z.infer<typeof HierarchyTablePanel>
export type HierarchyLevel = z.infer<typeof HierarchyLevel>
```

顶层 `superRefine` 末尾（`})` 之前）追加：

```ts
  // 层级表（P2）：层序 / 父子维度衔接 / 各层列形状——写侧给人话，不留到观看时才发现整棵树对不上。
  spec.panels.forEach((p, i) => {
    if (p.chart !== 'hierarchy_table') return
    const at = (tail: (string | number)[]) => ['panels', i, ...tail]
    const issue = (tail: (string | number)[], message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: at(tail), message })
    const order = p.levels.map((lv) => HIERARCHY_LEVELS.indexOf(lv.level))
    if (new Set(order).size !== order.length) issue(['levels'], 'HIERARCHY_LEVEL_UNIQUE')
    if (order.some((o, k) => k > 0 && o <= order[k - 1]!)) issue(['levels'], 'HIERARCHY_LEVEL_ORDER')
    const shapeOf = (lv: HierarchyLevel): string =>
      lv.measures.map((m) => `${m.label ?? ''}\u0000${m.format ?? 'number'}`).join('\u0001')
    p.levels.forEach((lv, li) => {
      if (new Set(lv.measures.map((m) => m.metricId)).size !== lv.measures.length) {
        issue(['levels', li, 'measures'], 'HIERARCHY_MEASURE_UNIQUE')
      }
      const unlabeled = lv.measures.findIndex((m) => m.label === undefined)
      if (unlabeled >= 0) issue(['levels', li, 'measures', unlabeled, 'label'], 'HIERARCHY_MEASURE_LABEL_REQUIRED')
      if (lv.sortBy !== undefined && lv.sortBy >= lv.measures.length) issue(['levels', li, 'sortBy'], 'HIERARCHY_SORT_MEASURE_RANGE')
      lv.mobileMeasures?.forEach((mi) => {
        if (mi >= lv.measures.length) issue(['levels', li, 'mobileMeasures'], 'HIERARCHY_MOBILE_MEASURE_RANGE')
      })
      if (li === 0) return
      const parent = p.levels[li - 1]!
      if (!parent.dims.every((d) => lv.dims.includes(d))) issue(['levels', li, 'dims'], 'HIERARCHY_DIMS_PREFIX')
      if (shapeOf(parent) !== shapeOf(lv)) issue(['levels', li, 'measures'], 'HIERARCHY_MEASURE_SHAPE')
    })
  })
```

L2 token 的指标集合循环里，多度量 table 分支之后追加：

```ts
    if (p.chart === 'hierarchy_table') { for (const lv of p.levels) for (const m of lv.measures) metricIds.add(m.metricId); continue }
```

- [ ] **Step 4: 页门/发布门/渲染闸的指标枚举**

`report-scope.ts`：

```ts
const DATA_CHARTS = new Set<ReportSpec['panels'][number]['chart']>(['line', 'bar', 'table', 'cross_table', 'waterfall', 'bullet', 'sparkline', 'kpi', 'hierarchy_table'])
```

`MetricIdPanel` 追加 `levels?: Array<{ measures: Array<{ metricId: string }> }>`；`metricIdsOf` 在多度量宽表分支之后追加：

```ts
  // 层级表（P2）：每层每个度量都是一个真实查询 ⇒ 全部进页门派生 / 源裁剪 / 渲染闸
  // （任一层某列不可见 ⇒ 整面板降级，与多度量宽表同语义）。
  if (panel.chart === 'hierarchy_table' && panel.levels !== undefined) {
    return [...new Set(panel.levels.flatMap((lv) => lv.measures.map((m) => m.metricId)))]
  }
```

在 `report-scope.test.ts` 的 `metricIdsOf` 用例组追加：

```ts
  it('★ 层级表：各层全部度量 id 都算面板指标（去重、保序）', () => {
    expect(metricIdsOf({
      chart: 'hierarchy_table',
      levels: [
        { measures: [{ metricId: 'wz:sale' }, { metricId: 'wz:rate' }] },
        { measures: [{ metricId: 'st:sale' }, { metricId: 'st:rate' }] },
      ],
    })).toEqual(['wz:sale', 'wz:rate', 'st:sale', 'st:rate'])
  })
```

- [ ] **Step 5: 取数体装配**

`report-query.ts`：`panelQueryBodyOf` 第一行加自取面板守卫；新增导出函数与类型：

```ts
export type HierarchyTablePanel = Extract<DataPanel, { chart: 'hierarchy_table' }>

/**
 * 层级表某层的逐度量查询体（P2）：每条 = 一次现成的服务端分组查询（`dimensions` = 本层 dims）。
 * 与多度量宽表同形 ⇒ R4 去重与结果缓存照常命中；args 由调用方用 `panelArgsOf` 装配好传入。
 */
export function hierarchyLevelBodiesOf(
  p: HierarchyTablePanel, levelIndex: number, args: Record<string, unknown>,
): Array<{ body: Record<string, unknown>; measure: number }> {
  const level = p.levels[levelIndex]
  if (level === undefined) throw new Error(`hierarchyLevelBodiesOf: 第 ${levelIndex} 层不存在（共 ${p.levels.length} 层）`)
  return level.measures.map((m, mi) => ({ body: { metricId: m.metricId, args, dimensions: level.dims }, measure: mi }))
}
```

`report-query.test.ts` 追加：

```ts
describe('层级表（P2）：hierarchyLevelBodiesOf', () => {
  const panel = {
    chart: 'hierarchy_table', title: '门店战区', args: {}, span: 24, timeScoped: true,
    levels: [
      { level: 'war_zone', dims: ['region_l1'], measures: [{ metricId: 'wz:a', label: 'A' }, { metricId: 'wz:b', label: 'B' }] },
      { level: 'store', dims: ['region_l1', 'branch_num'], measures: [{ metricId: 'st:a', label: 'A' }, { metricId: 'st:b', label: 'B' }] },
    ],
  } as const

  it('★ 每条 = { metricId, args, dimensions: 本层 dims }，层序即 measures 声明序', () => {
    expect(hierarchyLevelBodiesOf(panel, 1, { bizday: { from: '2026-12-01', to: '2026-12-04' } })).toEqual([
      { body: { metricId: 'st:a', args: { bizday: { from: '2026-12-01', to: '2026-12-04' } }, dimensions: ['region_l1', 'branch_num'] }, measure: 0 },
      { body: { metricId: 'st:b', args: { bizday: { from: '2026-12-01', to: '2026-12-04' } }, dimensions: ['region_l1', 'branch_num'] }, measure: 1 },
    ])
  })

  it('层级越界 ⇒ 抛（编程错误，不静默回空）', () => {
    expect(() => hierarchyLevelBodiesOf(panel, 2, {})).toThrow(/第 2 层不存在/)
    expect(() => panelQueryBodyOf(panel as never, {})).toThrow(/自取面板/)
  })
})
```

- [ ] **Step 6: 事实包不纳入层级表**

`report-facts.ts` 的 `if (p.chart === 'cross_table' || p.chart === 'waterfall' || …) continue` 追加 `|| p.chart === 'hierarchy_table'`，注释补一句「层级表同理：呈现型的多层组合，混入会污染驱动项」。

- [ ] **Step 7: 全绿 + 提交**

```bash
pnpm exec vitest run domain/report-spec.test.ts domain/report-scope.test.ts domain/report-query.test.ts domain/report-templates.test.ts domain/report-tokens.test.ts
pnpm --filter ./modules/data typecheck
git add modules/data/domain/report-spec.ts modules/data/domain/report-scope.ts modules/data/domain/report-query.ts modules/data/domain/report-facts.ts modules/data/domain/*.test.ts
git commit -m "feat(data): hierarchy_table 面板 schema 与写侧校验 (#3123)"
```

---

### Task 6: 抽出共用结果类型 + 树拼装纯函数

**Files:**
- Create: `modules/data/domain/report-view-result.ts`
- Modify: `modules/data/console/reports/ReportView.tsx`（删本地定义，改为 import）
- Create: `modules/data/console/reports/hierarchy.ts`
- Test: `modules/data/domain/report-view-result.test.ts`、`modules/data/console/reports/hierarchy.test.ts`

**Interfaces:**
- Produces: `type PanelResult`、`type OkResult`、`okResultOf(body)`、`batchResultOf(res)`、`mergeMeasureResults(measures, parts)`；
  `hierarchyTreeOf(panel, results)` → `HierarchyTree { roots, orphans }`、`flattenVisible(tree, expanded, loadedDepth)`、`missingDimsOf(level, result)`。

- [ ] **Step 1: 抽出 `report-view-result.ts`**

把 `ReportView.tsx` 里的 `TrustSignals` / `PanelResult` / `OkResult` / `okResultOf` / `mergeMeasureResults`（含各自的 doc 注释）**原样剪切**到新文件并 `export`；再补一个从批量回包映射结局的小函数：

```ts
/** `/query/batch` 的一条回包 → 渲染结局（缺席/未知 status 一律按错误，不猜）。 */
export function batchResultOf(res: Record<string, unknown> | undefined): PanelResult {
  if (res === undefined) return { kind: 'error', text: '查询缺失' }
  if (res.status === 'ok') return okResultOf(res)
  if (res.status === 'denied') return { kind: 'denied' }
  return { kind: 'error', text: `查询失败（${String(res.reason ?? 'unknown')}）` }
}
```

`ReportView.tsx` 顶部改为 `import { batchResultOf, mergeMeasureResults, okResultOf, type OkResult, type PanelResult } from '../../domain/report-view-result'`，分片循环里三行 if 改为 `return [key, batchResultOf(res)]`。

Create `modules/data/domain/report-view-result.test.ts`:

```ts
// report-view-result.test.ts — 渲染结局的纯函数（从 ReportView 抽出后首次有直接单测，P2）。
import { describe, expect, it } from 'vitest'
import { batchResultOf, mergeMeasureResults } from './report-view-result'

const ok = (columns: string[], rows: unknown[][], extra: Record<string, unknown> = {}) =>
  ({ kind: 'ok' as const, columns, rows, truncated: false, ...extra })

describe('mergeMeasureResults（多度量外连接）', () => {
  const measures = [
    { metricId: 'm1', label: '销售额', format: 'currency' as const },
    { metricId: 'm2', label: '订单数' },
  ]

  it('★ 维度列取首结果（含服务端插入的标签列），度量列按 label 追加；缺格 = null', () => {
    const out = mergeMeasureResults(measures, [
      ok(['system_book', 'brand_name', 'branch_num', 'branch_name', 'value'], [['3120', '熊喵', '1', '一店', 10]]),
      ok(['system_book', 'brand_name', 'branch_num', 'branch_name', 'value'], [['3120', '熊喵', '2', '二店', 7]]),
    ])
    expect(out.kind).toBe('ok')
    if (out.kind !== 'ok') return
    expect(out.columns).toEqual(['system_book', 'brand_name', 'branch_num', 'branch_name', '销售额', '订单数'])
    expect(out.rows).toEqual([
      ['3120', '熊喵', '1', '一店', 10, null],
      ['3120', '熊喵', '2', '二店', null, 7],
    ])
  })

  it('★ 任一度量 denied ⇒ 整面板 denied；否则任一 error ⇒ 返回该 error', () => {
    expect(mergeMeasureResults(measures, [ok(['k', 'value'], []), { kind: 'denied' }]).kind).toBe('denied')
    expect(mergeMeasureResults(measures, [{ kind: 'error', text: 'A' }, { kind: 'error', text: 'B' }])).toEqual({ kind: 'error', text: 'A' })
  })
})

describe('batchResultOf', () => {
  it('★ ok / denied / error / 缺席 四态', () => {
    expect(batchResultOf({ status: 'ok', columns: ['value'], rows: [[1]] })).toMatchObject({ kind: 'ok', columns: ['value'] })
    expect(batchResultOf({ status: 'denied', reason: 'metric_not_declared' })).toEqual({ kind: 'denied' })
    expect(batchResultOf({ status: 'error', reason: 'warehouse_error' })).toEqual({ kind: 'error', text: '查询失败（warehouse_error）' })
    expect(batchResultOf(undefined)).toEqual({ kind: 'error', text: '查询缺失' })
  })
})
```

- [ ] **Step 2: 写树拼装的失败测试**

Create `modules/data/console/reports/hierarchy.test.ts`:

```ts
// hierarchy.test.ts — 层级树拼装纯函数（P2，#3123）。
import { describe, expect, it } from 'vitest'
import { flattenVisible, hierarchyTreeOf, missingDimsOf } from './hierarchy'
import type { HierarchyTablePanel } from '../../domain/report-spec'

const measures = (p: string) => [
  { metricId: `${p}:sale`, label: '销售金额', format: 'currency' as const },
  { metricId: `${p}:rate`, label: '销售完成率', format: 'percent' as const },
]
const panel = {
  levels: [
    { level: 'war_zone', dims: ['region_l1'], measures: measures('wz'), sortBy: 1 },
    { level: 'region_l2', dims: ['region_l1', 'region_name'], measures: measures('rl'), sortBy: 1 },
    { level: 'store', dims: ['region_l1', 'region_name', 'system_book', 'branch_num'], measures: measures('st') },
  ],
} as unknown as HierarchyTablePanel

const ok = (columns: string[], rows: unknown[][]) => ({ kind: 'ok' as const, columns, rows, truncated: false })
const wz = ok(['region_l1', '销售金额', '销售完成率'], [
  ['东部战区', '100', 0.5], ['西部战区', '80', 0.9], ['南部战区', null, null],
])
const rl = ok(['region_l1', 'region_name', '销售金额', '销售完成率'], [
  ['东部战区', '东部一区', '60', 0.6], ['东部战区', '东部二区', '40', 0.4],
  ['西部战区', '西部一区', '80', 0.9], ['其它战区', '游离小区', '5', 0.1],
])
const st = ok(['region_l1', 'region_name', 'system_book', 'brand_name', 'branch_num', 'branch_name', '销售金额', '销售完成率'], [
  ['东部战区', '东部一区', '3120', '熊喵鲜生', '1', '一店', '60', 0.6],
  ['东部战区', '东部一区', '64188', '另一品牌', '1', '同名店', null, null],
])

describe('hierarchyTreeOf', () => {
  it('★ 只加载首层 ⇒ 只有根；节点名 = 本层自有维度，度量值按列 label 取', () => {
    const tree = hierarchyTreeOf(panel, [wz, null, null])
    expect(tree.roots.map((n) => [n.label, n.values, n.children.length])).toEqual([
      ['西部战区', ['80', 0.9], 0],      // sortBy=1（完成率）降序
      ['东部战区', ['100', 0.5], 0],
      ['南部战区', [null, null], 0],     // 空值排末
    ])
    expect(tree.orphans).toEqual([])
  })

  it('★ 三层都加载 ⇒ 按父层维度值挂接；账套作为弱化前缀；孤儿单列不丢', () => {
    const tree = hierarchyTreeOf(panel, [wz, rl, st])
    const east = tree.roots.find((n) => n.label === '东部战区')!
    expect(east.children.map((n) => n.label)).toEqual(['东部一区', '东部二区'])
    const r1 = east.children[0]!
    expect(r1.children.map((n) => [n.label, n.tag, n.values[0]])).toEqual([
      ['一店', '熊喵鲜生', '60'],
      ['同名店', '另一品牌', null],
    ])
    expect(r1.children.map((n) => n.key)).toEqual([...new Set(r1.children.map((n) => n.key))]) // 同店号跨账套不撞键
    expect(tree.orphans.map((o) => [o.depth, o.node.label])).toEqual([[1, '游离小区']])
  })

  it('某层结果为空集 ⇒ 该层无节点，父节点保持可展开（只是没有子行）', () => {
    const tree = hierarchyTreeOf(panel, [wz, ok(['region_l1', 'region_name', '销售金额', '销售完成率'], []), null])
    expect(tree.roots.every((n) => n.children.length === 0)).toBe(true)
  })
})

describe('flattenVisible / missingDimsOf', () => {
  it('★ 只走已展开的节点；深度即缩进层级', () => {
    const tree = hierarchyTreeOf(panel, [wz, rl, st])
    const eastKey = tree.roots.find((n) => n.label === '东部战区')!.key
    const flat = flattenVisible(tree, new Set([eastKey]))
    expect(flat.map((n) => [n.depth, n.label])).toEqual([
      [0, '西部战区'], [0, '东部战区'], [1, '东部二区'], [1, '东部一区'], [0, '南部战区'],
    ])
    expect(tree.roots.find((n) => n.key === eastKey)!.children[0]!.values).toEqual(['60', 0.6])
  })

  it('★ 返回结果缺维度列 ⇒ 点名缺失维（不把 undefined 拼进路径）', () => {
    expect(missingDimsOf(panel.levels[2]!, ok(['region_l1', 'value'], []))).toEqual(['region_name', 'system_book', 'branch_num'])
    expect(missingDimsOf(panel.levels[0]!, wz)).toEqual([])
  })
})
```

- [ ] **Step 3: 跑测试确认失败**

Run: `pnpm exec vitest run console/reports/hierarchy.test.ts`
Expected: FAIL（`./hierarchy` 模块不存在）

- [ ] **Step 4: 实现 `hierarchy.ts`**

```ts
// hierarchy.ts — 层级树的拼装（P2，spec 2026-12-04-goal-dashboard-p2-hierarchy-design.md）。
//
// 纯函数、无 IO：输入是各层**已经合并好**的多度量结果（列 = [维度…, 含服务端插入的标签列…, 各度量 label…]），
// 输出是一棵可折叠的树。三条纪律：
//  · **零算术**：每格的数逐字来自它自己那次 /query；比率是本层 ratio 指标在服务端算好的；
//  · 父子匹配 = 「父层 dims 在两行上的取值相等」，不依赖任何 id 之外的隐含关系；
//  · 挂不上父节点的行**不丢**：单列进 orphans，由组件显式呈现（「未归入上级」），不静默吞掉。
import type { HierarchyLevel, HierarchyTablePanel } from '../../domain/report-spec'
import type { OkResult } from '../../domain/report-view-result'

/** 键列 → 展示名列（与 `domain/dimension-labels.ts` 的插入规则同源：标签紧跟键列）。 */
const LABEL_COLUMN_OF: Readonly<Record<string, string>> = {
  system_book: 'brand_name',
  branch_num: 'branch_name',
  region_id: 'region_name',
}

export interface HierarchyNode {
  /** 全局唯一：层下标 + 各层维度值自上而下拼接。 */
  key: string
  depth: number
  /** 节点名 = 本层最后一个自有维度的展示值。 */
  label: string
  /** 其余自有维度（如账套/品牌）的展示值，渲染成弱化前缀。 */
  tag: string
  /** 各度量的原始值（与 `levels[depth].measures` 同序；缺 = null）。 */
  values: unknown[]
  children: HierarchyNode[]
}

export interface HierarchyTree {
  roots: HierarchyNode[]
  orphans: Array<{ depth: number; node: HierarchyNode }>
}

const displayValue = (v: unknown): string => (v === null || v === undefined ? '—' : String(v))

/** 本层结果缺哪些声明的维度列（缺维 ⇒ 该层不可拼树，调用方显式报错）。 */
export function missingDimsOf(level: HierarchyLevel, result: OkResult): string[] {
  return level.dims.filter((d) => !result.columns.includes(d))
}

/**
 * @param panel 只用 `levels`
 * @param results 下标 = 层下标；未加载 / 失败的层传 null（其行不出现，子层自然也拼不上）
 */
export function hierarchyTreeOf(
  panel: Pick<HierarchyTablePanel, 'levels'>,
  results: ReadonlyArray<OkResult | null>,
): HierarchyTree {
  const levels = panel.levels
  const roots: HierarchyNode[] = []
  const orphans: HierarchyTree['orphans'] = []
  /** 每层的「路径 → 节点」表（路径 = 本层 dims 的值）。 */
  const byPath: Array<Map<string, HierarchyNode>> = []

  for (let li = 0; li < levels.length; li++) {
    const r = results[li]
    const lv = levels[li]!
    const table = new Map<string, HierarchyNode>()
    byPath.push(table)
    if (r === null) continue
    const parentDims = li === 0 ? [] : levels[li - 1]!.dims
    const own = lv.dims.filter((d) => !parentDims.includes(d))
    const display = (d: string, row: unknown[]): string => {
      const labelCol = LABEL_COLUMN_OF[d]
      const ci = labelCol !== undefined && r.columns.includes(labelCol) ? r.columns.indexOf(labelCol) : r.columns.indexOf(d)
      return ci < 0 ? '—' : displayValue(row[ci])
    }
    for (const row of r.rows) {
      const path = lv.dims.map((d) => String(row[r.columns.indexOf(d)])).join('\u0000')
      let node = table.get(path)
      if (node === undefined) {
        node = {
          key: `${li}\u0001${path}`, depth: li,
          label: display(own[own.length - 1]!, row),
          tag: own.slice(0, -1).map((d) => display(d, row)).join(' / '),
          values: lv.measures.map(() => null),
          children: [],
        }
        table.set(path, node)
        if (li === 0) roots.push(node)
        else {
          const parentPath = parentDims.map((d) => String(row[r.columns.indexOf(d)])).join('\u0000')
          const parent = byPath[li - 1]!.get(parentPath)
          if (parent === undefined) orphans.push({ depth: li, node })
          else parent.children.push(node)
        }
      }
      lv.measures.forEach((m, mi) => {
        const ci = r.columns.indexOf(m.label ?? m.metricId)
        if (ci >= 0) node!.values[mi] = row[ci]
      })
    }
    // 同级排序：按声明的度量列降序，空值排末（legacy 的「按完成率从高到低」）。
    if (lv.sortBy !== undefined) {
      const score = (n: HierarchyNode): number => {
        const v = n.values[lv.sortBy!]
        const num = typeof v === 'number' ? v : Number(v)
        return v === null || v === undefined || v === '' || !Number.isFinite(num) ? -Infinity : num
      }
      const sortSiblings = (list: HierarchyNode[]): void => list.sort((a, b) => score(b) - score(a))
      if (li === 0) sortSiblings(roots)
      else for (const parent of byPath[li - 1]!.values()) sortSiblings(parent.children)
    }
  }
  return { roots, orphans }
}

/** 可见行（深度优先）：只进入「已展开」的节点；返回顺序即渲染顺序。 */
export function flattenVisible(tree: HierarchyTree, expanded: ReadonlySet<string>): HierarchyNode[] {
  const out: HierarchyNode[] = []
  const walk = (nodes: HierarchyNode[]): void => {
    for (const n of nodes) {
      out.push(n)
      if (n.children.length > 0 && expanded.has(n.key)) walk(n.children)
    }
  }
  walk(tree.roots)
  return out
}
```

- [ ] **Step 5: 全绿 + 提交**

```bash
pnpm exec vitest run domain/report-view-result.test.ts console/reports/hierarchy.test.ts console/reports/SpecView.test.tsx
pnpm --filter ./modules/data --filter ./apps/web typecheck
git add modules/data/domain/report-view-result.ts modules/data/domain/report-view-result.test.ts modules/data/console/reports/hierarchy.ts modules/data/console/reports/hierarchy.test.ts modules/data/console/reports/ReportView.tsx
git commit -m "refactor(data): 抽出渲染结局纯函数 + 层级树拼装 (#3123)"
```

---

### Task 7: `HierarchyTable` 组件与 ReportView 接入

**Files:**
- Create: `modules/data/console/reports/HierarchyTable.tsx`
- Create: `modules/data/console/reports/HierarchyTable.test.tsx`
- Modify: `modules/data/console/reports/ReportView.tsx`
- Modify: `modules/data/console/reports/LayoutEditorModal.tsx`
- Test: `modules/data/console/reports/SpecView.test.tsx`

**Interfaces:**
- Consumes: Task 5 的 `hierarchyLevelBodiesOf`、`QUERY_BATCH_MAX` / `chunkOf`；Task 6 的 `batchResultOf` / `mergeMeasureResults` / `hierarchyTreeOf` / `flattenVisible` / `missingDimsOf`。
- Produces: `<HierarchyTable panel args onSettled? />`（props 与 `KpiCard` 同款：`args` 由 ReportView 用 `argsOf(p)` 装配；`onSettled` 在首层落定后调一次）。

- [ ] **Step 1: 写失败的组件测试**

Create `modules/data/console/reports/HierarchyTable.test.tsx`:

```tsx
// HierarchyTable.test.tsx — 层级表组件（P2，#3123）：按层加载 / 折叠 / 降级 / 窄屏行详情。
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { apiSend, useIsMobile } = vi.hoisted(() => ({ apiSend: vi.fn(), useIsMobile: vi.fn(() => false) }))
vi.mock('../lib/api', () => ({ apiSend, messageOf: (e: unknown) => String((e as Error)?.message ?? e) }))
vi.mock('../lib/useIsMobile', () => ({ useIsMobile }))

import { HierarchyTable } from './HierarchyTable'
import type { HierarchyTablePanel } from '../../domain/report-spec'

const panel: HierarchyTablePanel = {
  chart: 'hierarchy_table', title: '门店战区', args: {}, span: 24, timeScoped: true,
  levels: [
    {
      level: 'war_zone', dims: ['region_l1'], sortBy: 1, mobileMeasures: [1],
      measures: [
        { metricId: 'wz:sale', label: '销售金额', format: 'currency' },
        { metricId: 'wz:rate', label: '销售完成率', format: 'percent', target: 1, colorSemantics: 'target' },
      ],
    },
    {
      level: 'store', dims: ['region_l1', 'branch_num'],
      measures: [
        { metricId: 'st:sale', label: '销售金额', format: 'currency' },
        { metricId: 'st:rate', label: '销售完成率', format: 'percent', target: 1, colorSemantics: 'target' },
      ],
    },
  ],
}

const data: Record<string, { columns: string[]; rows: unknown[][] }> = {
  'wz:sale': { columns: ['region_l1', 'value'], rows: [['东部战区', 100], ['西部战区', 80]] },
  'wz:rate': { columns: ['region_l1', 'value'], rows: [['东部战区', 0.5], ['西部战区', 1.2]] },
  'st:sale': { columns: ['region_l1', 'branch_num', 'value'], rows: [['东部战区', '1', 60], ['西部战区', '9', 80]] },
  'st:rate': { columns: ['region_l1', 'branch_num', 'value'], rows: [['东部战区', '1', 0.6]] },
}

type Sent = Array<{ metricId: string; dimensions?: string[] }>
/** 已发出的全部查询条目（按发出顺序摊平）。 */
const sent = (): Sent[] => apiSend.mock.calls.map((c) => (c[2] as { queries: Sent }).queries)

function stubBatch(opts: { denied?: Set<string>; levelError?: string } = {}): void {
  apiSend.mockImplementation(async (_path: string, _method: string, body: { queries: Array<{ id: string; metricId: string }> }) => ({
    results: body.queries.map((q) => {
      if (opts.denied?.has(q.metricId)) return { id: q.id, status: 'denied', reason: 'metric_not_declared' }
      if (opts.levelError !== undefined && q.metricId.startsWith('st:')) return { id: q.id, status: 'error', reason: opts.levelError }
      return { id: q.id, status: 'ok', truncated: false, ...data[q.metricId] }
    }),
  }))
}

beforeEach(() => { apiSend.mockReset(); useIsMobile.mockReturnValue(false) })
afterEach(cleanup)

describe('HierarchyTable', () => {
  it('★ 首屏只查首层（服务端分组、按完成率降序、达标着色）；首层落定后调一次 onSettled', async () => {
    stubBatch()
    const settled = vi.fn()
    render(<HierarchyTable panel={panel} args={{ bizday: { from: '2026-12-01', to: '2026-12-04' } }} onSettled={settled} />)
    expect(await screen.findByText('西部战区')).toBeInTheDocument()
    const rows = document.querySelectorAll('[data-testid="hierarchy-table"] tbody tr.ant-table-row')
    expect([...rows].map((tr) => tr.querySelector('td')?.textContent)).toEqual(['▸西部战区', '▸东部战区'])
    expect(sent().flat().map((q) => q.metricId)).toEqual(['wz:sale', 'wz:rate'])
    for (const q of sent().flat()) expect(q.dimensions).toEqual(['region_l1'])
    // 达标（≥100%）绿、未达标红：按原始值判定，显示值已格式化
    const red = screen.getByText('50.00%')
    expect(['#E5484D', 'rgb(229, 72, 77)']).toContain(red.style.color)
    const green = screen.getByText('120.00%')
    expect(['#0FA958', 'rgb(15, 169, 88)']).toContain(green.style.color)
    // 无目标语义的列不染色
    expect(screen.getByText('¥80.00').style.color).toBe('')
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it('★ 展开才查下一层；已加载的层不重复查；收起不再发请求', async () => {
    stubBatch()
    render(<HierarchyTable panel={panel} args={{}} />)
    await screen.findByText('西部战区')
    fireEvent.click(screen.getAllByRole('button', { name: '展开' })[0]!)   // 西部战区
    expect(await screen.findByText('9')).toBeInTheDocument()
    expect(sent().flat().map((q) => q.metricId)).toEqual(['wz:sale', 'wz:rate', 'st:sale', 'st:rate'])
    expect(sent()[1]).toHaveLength(2)
    for (const q of sent()[1]!) expect(q.dimensions).toEqual(['region_l1', 'branch_num'])

    fireEvent.click(screen.getAllByRole('button', { name: '展开' })[0]!)   // 东部战区：层已加载 ⇒ 不发查询
    expect(await screen.findByText('1')).toBeInTheDocument()
    expect(sent()).toHaveLength(2)
    fireEvent.click(screen.getAllByRole('button', { name: '收起' })[0]!)   // 西部战区收起
    expect(screen.queryByText('9')).not.toBeInTheDocument()
    expect(sent()).toHaveLength(2)
  })

  it('★ 首层任一度量 denied ⇒ 整面板降级，没有展开入口', async () => {
    stubBatch({ denied: new Set(['wz:rate']) })
    render(<HierarchyTable panel={panel} args={{}} />)
    expect(await screen.findByText('这条口径当前不可用')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '展开' })).not.toBeInTheDocument()
  })

  it('★ 下层失败不塌上层：表照常、上方一行人话、节点不再可展开', async () => {
    stubBatch({ levelError: 'warehouse_error' })
    render(<HierarchyTable panel={panel} args={{}} />)
    await screen.findByText('西部战区')
    fireEvent.click(screen.getAllByRole('button', { name: '展开' })[0]!)
    expect(await screen.findByText('下一层数据加载失败：查询失败（warehouse_error）')).toBeInTheDocument()
    expect(screen.getByText('西部战区')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('button', { name: '展开' })).not.toBeInTheDocument())
  })

  it('★ 窄屏：只显示 mobileMeasures 列；行末「详情」抽屉列出该层全部度量', async () => {
    useIsMobile.mockReturnValue(true)
    stubBatch()
    render(<HierarchyTable panel={panel} args={{}} />)
    await screen.findByText('西部战区')
    const header = document.querySelector('[data-testid="hierarchy-table"] thead')?.textContent ?? ''
    expect(header).toContain('销售完成率')
    expect(header).not.toContain('销售金额')
    fireEvent.click(screen.getAllByRole('button', { name: '详情' })[0]!)
    const drawer = await screen.findByText('销售金额')   // 抽屉里的全字段
    expect(drawer).toBeInTheDocument()
    // 表格里的 ¥80.00 + 抽屉里的 ¥80.00
    expect(screen.getAllByText('¥80.00')).toHaveLength(2)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm exec vitest run console/reports/HierarchyTable.test.tsx`（cwd `modules/data`）
Expected: FAIL（`./HierarchyTable` 模块不存在）

- [ ] **Step 3: 组件**

Create `modules/data/console/reports/HierarchyTable.tsx`:

```tsx
// HierarchyTable.tsx — 层级表（P2，spec 2026-12-04-goal-dashboard-p2-hierarchy-design.md）。
//
// 自取面板（与 KpiCard / AiTextPanel 同款）：**不进** ReportView 的统一 jobs 循环。
//  · 每层 = 一次「按本层 dims 服务端分组」的多度量宽表：N 个度量 = N 条 /query（经 /query/batch，
//    按 QUERY_BATCH_MAX 分片）；授权 / 掩码 / 审计与单条 /query 同一条链，本组件零新查询路径。
//  · **按层加载**：首屏只查第 1 层；展开某层的节点才查下一层（三层 39 条查询不必一次全发）。
//  · **零算术**：每格的数逐字来自它自己那次 /query；树只是把各层行按维度值父子相接。
//  · 窄屏（<768px）：只显示 mobileMeasures 指定的列，行末「详情」打开抽屉看该层全部度量
//    （对齐 legacy 的行详情抽屉）；宽表不在手机上横向滚动（R3 约束）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Drawer, Spin, Table, Tooltip, Typography } from 'antd'
import type { TableProps } from 'antd'
import { flattenVisible, hierarchyTreeOf, missingDimsOf, type HierarchyNode } from './hierarchy'
import { QUERY_BATCH_MAX, chunkOf } from '../../domain/report-batch'
import { hierarchyLevelBodiesOf } from '../../domain/report-query'
import { batchResultOf, mergeMeasureResults, type OkResult, type PanelResult } from '../../domain/report-view-result'
import type { HierarchyTablePanel as HierarchyPanel } from '../../domain/report-spec'
import { formatValue } from '../../domain/report-format'
import { useIsMobile } from '../lib/useIsMobile'
import { apiSend, messageOf } from '../lib/api'

const GREEN = '#0FA958'
const RED = '#E5484D'

/** 列头 tooltip：只给口径不是自明的列（规则细节进 tooltip，不常驻版面——DESIGN.md Copy Discipline）。 */
const COLUMN_HINT: Readonly<Record<string, string>> = {
  当日销售金额: '期内最新一个完整数据日的销售额（不含物化当天）',
  当日配送金额: '期内最新一个完整数据日的配送额（不含物化当天）',
  剩余日均销售目标: '（销售目标 − 销售金额）÷ 剩余天数（至少 1 天）',
  剩余日均配送目标: '（配送目标 − 配送金额）÷ 剩余天数（至少 1 天）',
  配销比目标: '配送目标 ÷ 销售目标',
  配销比: '配送金额 ÷ 销售金额',
}

/**
 * 一层的度量查询：去重 → 按服务端单次上限分片 → 逐条映射结局 → 外连接成一张宽表结果。
 * 任一度量 denied ⇒ 整层 denied；否则任一 error ⇒ 返回该 error（与多度量宽表同语义）。
 */
async function loadLevel(panel: HierarchyPanel, li: number, args: Record<string, unknown>): Promise<PanelResult> {
  const jobs = hierarchyLevelBodiesOf(panel, li, args)
  // 同层内请求体逐字相同（同指标被两列引用）⇒ 只发一次、回包扇出（与 ReportView 的 R4 去重同一纪律）。
  const byKey = new Map<string, Record<string, unknown>>()
  for (const { body } of jobs) byKey.set(JSON.stringify(body), body)
  const keys = [...byKey.keys()]
  const outcomes = new Map<string, PanelResult>()
  await Promise.all(chunkOf(keys, QUERY_BATCH_MAX).map(async (chunk) => {
    try {
      const b = await apiSend('/query/batch', 'POST', {
        queries: chunk.map((key, i) => ({ id: String(i), ...byKey.get(key) })),
      }) as { results?: Array<Record<string, unknown>> }
      const results = b.results ?? []
      // id 是**本片内**的对位键（片与片是各自的请求，互不相干）。
      chunk.forEach((key, i) => outcomes.set(key, batchResultOf(results.find((r) => r.id === String(i))))
    } catch (e) {
      const failed: PanelResult = { kind: 'error', text: messageOf(e) }
      chunk.forEach((key) => outcomes.set(key, failed))
    }
  }))
  return mergeMeasureResults(
    panel.levels[li]!.measures,
    jobs.map(({ body }) => outcomes.get(JSON.stringify(body)) ?? { kind: 'error', text: '查询缺失' }),
  )
}

const isBlank = (v: unknown): boolean => v === null || v === undefined || v === ''

export function HierarchyTable({
  panel, args, onSettled,
}: {
  panel: HierarchyPanel
  /** 与页面查询同源的 args（ReportView 用 panelArgsOf 装配好传入）。 */
  args: Record<string, unknown>
  /** 首层落定（成功或失败）后调一次——「打印全部」的就绪判据。 */
  onSettled?: () => void
}) {
  const isMobile = useIsMobile()
  const [states, setStates] = useState<Record<number, PanelResult | undefined>>({})
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [detail, setDetail] = useState<HierarchyNode | null>(null)
  const inFlight = useRef(new Set<number>())
  const argsKey = JSON.stringify(args)

  const load = useCallback(async (li: number): Promise<void> => {
    if (inFlight.current.has(li)) return
    inFlight.current.add(li)
    try {
      const result = await loadLevel(panel, li, JSON.parse(argsKey) as Record<string, unknown>)
      setStates((prev) => ({ ...prev, [li]: result }))
    } finally {
      inFlight.current.delete(li)
    }
  }, [panel, argsKey])

  // 首屏只查第 1 层；args（期间/筛选）变了 ⇒ 整棵树重置重查。
  useEffect(() => {
    setStates({})
    setExpanded(new Set())
    setDetail(null)
    void load(0)
  }, [load])

  const settledRef = useRef(onSettled)
  settledRef.current = onSettled
  const firstState = states[0]
  useEffect(() => { if (firstState !== undefined) settledRef.current?.() }, [firstState])

  const toggle = (node: HierarchyNode): void => {
    const nextLi = node.depth + 1
    if (nextLi < panel.levels.length && states[nextLi] === undefined) void load(nextLi)
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(node.key)) next.delete(node.key)
      else next.add(node.key)
      return next
    })
  }

  const loadedKey = JSON.stringify(panel.levels.map((_, li) => (states[li]?.kind === 'ok' ? li : -1)))
  const tree = useMemo(
    () => hierarchyTreeOf(panel, panel.levels.map((_, li) => (states[li]?.kind === 'ok' ? states[li] as OkResult : null))),
    // states 每次渲染是新对象 ⇒ 依赖用「哪些层已 ok」的值签名（args 变化会先把 states 清空 ⇒ 签名必变）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [panel, loadedKey],
  )
  const rows = useMemo(() => flattenVisible(tree, expanded), [tree, expanded])

  if (firstState === undefined) return <Spin size="small" />
  if (firstState.kind === 'denied') return <Alert type="warning" showIcon message="这条口径当前不可用" />
  if (firstState.kind === 'error') return <Alert type="error" showIcon message={firstState.text} />

  // 已 ok 的层缺声明维度 ⇒ 无从拼树（显式点名，不把 undefined 拼进路径）。
  const gapLevel = panel.levels.find((lv, li) => states[li]?.kind === 'ok' && missingDimsOf(lv, states[li] as OkResult).length > 0)
  if (gapLevel !== undefined) {
    const li = panel.levels.indexOf(gapLevel)
    return <Alert type="error" showIcon message={`返回结果缺少维度列：${missingDimsOf(gapLevel, states[li] as OkResult).join('、')}`} />
  }
  // 下层失败 / 被拒不塌上层：表照常，上方一行人话；下一层不可用 ⇒ 节点不再给展开入口。
  const brokenBelow = panel.levels.findIndex((_, li) => li > 0 && states[li] !== undefined && states[li]?.kind !== 'ok')
  const nextUnavailable = (depth: number): boolean => {
    const s = states[depth + 1]
    return s !== undefined && s.kind !== 'ok'
  }
  const notice = brokenBelow < 0 ? null : states[brokenBelow]?.kind === 'denied'
    ? <Alert type="warning" showIcon message="下一层的口径当前不可用" style={{ marginBottom: 8 }} />
    : <Alert type="error" showIcon message={`下一层数据加载失败：${(states[brokenBelow] as { text: string }).text}`} style={{ marginBottom: 8 }} />

  const first = panel.levels[0]!
  const shown = first.measures
    .map((m, mi) => ({ m, mi }))
    .filter(({ mi }) => !isMobile || first.mobileMeasures?.includes(mi) === true)

  const columns: TableProps<HierarchyNode>['columns'] = [
    {
      title: '战区 / 小区 / 门店', key: '__label', fixed: 'left',
      render: (_: unknown, node) => {
        const canDrill = node.depth + 1 < panel.levels.length && !nextUnavailable(node.depth)
        const isOpen = expanded.has(node.key)
        return (
          <div style={{ paddingLeft: node.depth * 20, display: 'flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
            {canDrill ? (
              <Button type="text" size="small" aria-label={isOpen ? '收起' : '展开'} aria-expanded={isOpen} onClick={() => toggle(node)}>
                {isOpen ? '▾' : '▸'}
              </Button>
            ) : <span style={{ display: 'inline-block', width: 24 }} />}
            {node.tag !== '' && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>{node.tag} / </Typography.Text>
            )}
            <span style={{ fontWeight: node.depth === 0 ? 600 : 400 }}>{node.label}</span>
          </div>
        )
      },
    },
    ...shown.map(({ m, mi }) => ({
      title: COLUMN_HINT[m.label ?? ''] === undefined
        ? (m.label ?? m.metricId)
        : <Tooltip title={COLUMN_HINT[m.label ?? '']}><span>{m.label}</span></Tooltip>,
      key: `m${mi}`, align: 'right' as const,
      render: (_: unknown, node) => {
        const raw = node.values[mi]
        // 各层列形状一致（写侧已校验）⇒ 格式与颜色语义取**该层自己的**度量声明。
        const own = panel.levels[node.depth]!.measures[mi]!
        const num = typeof raw === 'number' ? raw : Number(raw)
        const text = isBlank(raw) ? '-' : Number.isFinite(num) ? formatValue(num, own.format ?? 'number') : String(raw)
        const color = own.colorSemantics === 'target' && own.target !== undefined && !isBlank(raw) && Number.isFinite(num)
          ? (num >= own.target ? GREEN : RED)
          : undefined
        return <span style={color === undefined ? undefined : { color }}>{text}</span>
      },
    })),
    ...(isMobile ? [{
      title: '', key: '__detail', width: 44,
      render: (_: unknown, node: HierarchyNode) => (
        <Button type="text" size="small" aria-label="详情" onClick={() => setDetail(node)}>▸</Button>
      ),
    }] : []),
  ]

  return (
    <>
      {notice}
      <div data-testid="hierarchy-table" style={{ overflowX: 'auto' }}>
        <Table<HierarchyNode>
          size="small" rowKey="key" pagination={false} scroll={{ x: 'max-content' }}
          locale={{ emptyText: '这一期还没有目标数据' }}
          dataSource={rows} columns={columns}
        />
      </div>
      {tree.orphans.length > 0 && (
        <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 4 }}>
          另有 {tree.orphans.length} 行未归入上级
        </Typography.Text>
      )}
      {firstState.truncated && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>结果超过单次查询上限，已截断</Typography.Text>
      )}
      <Drawer
        open={detail !== null} placement="bottom" height="70vh"
        title={detail === null ? '' : `${detail.tag === '' ? '' : `${detail.tag} / `}${detail.label}`}
        onClose={() => setDetail(null)}
      >
        {detail !== null && (
          <Table
            size="small" pagination={false} showHeader={false} rowKey="k"
            dataSource={panel.levels[detail.depth]!.measures.map((m, mi) => ({
              k: m.label ?? m.metricId,
              v: isBlank(detail.values[mi]) ? '-' : formatValue(Number(detail.values[mi]), m.format ?? 'number'),
            }))}
            columns={[{ dataIndex: 'k' }, { dataIndex: 'v', align: 'right' as const }]}
          />
        )}
      </Drawer>
    </>
  )
}
```

- [ ] **Step 4: 跑组件测试至全绿**

Run: `pnpm exec vitest run console/reports/HierarchyTable.test.tsx`
Expected: 5 passed

- [ ] **Step 5: ReportView 接入 + 集成测试**

`ReportView.tsx` 三处：

1. import：`import { HierarchyTable } from './HierarchyTable'`
2. jobs 循环的跳过条件（注释补「层级表自取、按层加载」）：

```ts
      if (p.chart === 'text' || p.chart === 'kpi' || p.chart === 'ai_text' || p.chart === 'hierarchy_table') return
```

3. 打印就绪：`if (p.chart === 'kpi' || p.chart === 'ai_text' || p.chart === 'hierarchy_table') selfFetchIdx.push(i)`
4. `renderPanel` 在 `) : p.chart === 'kpi' ? (` 之前插入：

```tsx
      ) : p.chart === 'hierarchy_table' ? (
        // 层级表（P2）自取：首屏只查第 1 层，展开才查下一层；args 与页面查询同源（panelArgsOf）。
        // 监控按钮暂不挂：监控求值按「单指标面板」建模，多层多度量的面板不在其语义内。
        <Card size="small" title={p.title}>
          <HierarchyTable
            key={`${i}:${JSON.stringify(period)}:${JSON.stringify(filterValues)}`}
            panel={p}
            args={argsOf(p)}
            onSettled={() => markSettled(i)}
          />
        </Card>
```

`LayoutEditorModal.tsx` 的 `CHART_LABEL` 追加 `hierarchy_table: '层级表'`。

`SpecView.test.tsx`：夹具 `Panel` 的 `chart` 联合类型追加 `'hierarchy_table'`，并加字段

```ts
  /** 层级表（P2）；只造集成用例用得到的键。 */
  levels?: Array<{
    level: 'war_zone' | 'region_l2' | 'store' | 'total'
    dims: string[]
    measures: Array<{ metricId: string; label: string; format?: 'currency' | 'number' | 'percent'; target?: number; colorSemantics?: 'target' }>
    sortBy?: number
  }>
```

文件末尾追加集成用例（验证的是**接线**：层级面板不进统一取数循环）：

```ts
describe('层级表接入报表页（P2）', () => {
  it('★ 层级表面板不进统一 jobs 循环：页面发出的查询体只有首层的度量', async () => {
    stub({ panels: [{
      chart: 'hierarchy_table', title: '门店战区', args: {}, span: 24,
      levels: [
        { level: 'war_zone', dims: ['region_l1'], measures: [{ metricId: 'wz:sale', label: '销售金额', format: 'currency' }] },
        { level: 'store', dims: ['region_l1', 'branch_num'], measures: [{ metricId: 'st:sale', label: '销售金额', format: 'currency' }] },
      ],
    }] }, {
      'wz:sale': { columns: ['region_l1', 'value'], rows: [['东部战区', 100]] },
    }, new Set())
    renderView()
    expect(await screen.findByText('东部战区')).toBeInTheDocument()
    expect(queryBodies().map((b) => b.metricId)).toEqual(['wz:sale'])
  })
})
```

- [ ] **Step 6: 全绿 + 类型检查 + 提交**

```bash
pnpm exec vitest run console/reports                # cwd modules/data
pnpm --filter ./modules/data --filter ./apps/web typecheck
git add modules/data/console/reports/HierarchyTable.tsx modules/data/console/reports/HierarchyTable.test.tsx modules/data/console/reports/ReportView.tsx modules/data/console/reports/LayoutEditorModal.tsx modules/data/console/reports/SpecView.test.tsx
git commit -m "feat(data): 层级表组件（按层加载 / 折叠 / 窄屏行详情）(#3123)"
```

---
### Task 8: 模板层级槽位 + `goal_dashboard_p1` 升级

**Files:**
- Modify: `modules/data/domain/report-templates.ts`
- Test: `modules/data/domain/report-templates.test.ts`、`scripts/goal-period-report.test.mjs`（不改，回归）

**Interfaces:**
- Consumes: Task 2 的指标 id 规则；Task 5 的 `HierarchyTablePanel` / `hierarchyLevelBodiesOf`。
- Produces: `TemplateChart` 含 `'hierarchy_table'`；`TemplateLevel`、`TemplateSlot.levels?`；`GOAL_DASHBOARD_VALUES` 新增 39 个树键（`t_wz_*` / `t_rl_*` / `t_st_*`），移除 8 个 `z_*` 键；`scripts/goal-period-report.mjs` 零改动（它只消费 `GOAL_DASHBOARD_VALUES` + `compileTemplate`）。

- [ ] **Step 1: 写失败的模板测试**

`report-templates.test.ts`：import 追加 `hierarchyLevelBodiesOf`（from `./report-query`）与类型 `HierarchyTablePanel`；`目标看板 P1 模板` describe 的前两个用例替换为：

```ts
  it('6 KPI + 品牌表 + 层级树；树 = 战区/小区/门店三层 × 13 列', () => {
    expect(dash.slots.map((s) => s.chart)).toEqual([
      'kpi', 'kpi', 'kpi', 'kpi', 'kpi', 'kpi', 'table', 'hierarchy_table',
    ])
    expect(dash.slots.find((s) => s.key === 'brand')!.measures).toHaveLength(7)
    const tree = dash.slots.find((s) => s.key === 'tree')!
    expect(tree.levels!.map((lv) => [lv.level, lv.dims])).toEqual([
      ['war_zone', ['region_l1']],
      ['region_l2', ['region_l1', 'region_name']],
      ['store', ['region_l1', 'region_name', 'system_book', 'branch_num']],
    ])
    for (const lv of tree.levels!) {
      expect(lv.measures.map((m) => m.label)).toEqual([
        '销售目标', '销售金额', '销售完成率', '配送目标', '配送金额', '配送完成率', '当日销售金额', '当日配送金额',
        '剩余日均销售目标', '剩余日均配送目标', '配销比目标', '配销比', '出库毛利',
      ])
      expect(lv.sortBy).toBe(2)
      expect(lv.mobileMeasures).toEqual([2, 5, 6])   // 窄屏：销售完成率 / 配送完成率 / 当日销售金额
    }
  })

  it('编译 → 合法 spec，8 个面板；树三层的每条查询都下推本层 dims，指标落在各层命名空间', () => {
    const out = compileTemplate(dash, GOAL_DASHBOARD_VALUES)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    const parsed = ReportSpecSchema.safeParse({ ...out.spec, period: { mode: 'month', month: '2026-12' } })
    expect(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues)).toBe(true)
    expect(out.spec.panels).toHaveLength(8)
    const tree = out.spec.panels.find((p) => p.chart === 'hierarchy_table') as HierarchyTablePanel
    expect(tree.levels.map((lv) => lv.measures.length)).toEqual([13, 13, 13])
    const idsOf = (li: number): string[] => hierarchyLevelBodiesOf(tree, li, {}).map(({ body }) => String(body.metricId))
    expect(idsOf(0).slice(0, 3)).toEqual([
      'lemeng:goal_target:monthly_store_breakdown_war_zone_sale',
      'lemeng:goal:monthly_store_breakdown_war_zone_sale_actual',
      'lemeng:goal:monthly_store_breakdown_war_zone_sale_rate',
    ])
    expect(idsOf(1)[0]).toBe('lemeng:goal_target:monthly_store_breakdown_region_l2_sale')
    expect(idsOf(2)[0]).toBe('lemeng:goal_target:monthly_store_breakdown_store_sale')
    for (const li of [0, 1, 2]) {
      for (const { body } of hierarchyLevelBodiesOf(tree, li, {})) expect(body.dimensions).toEqual(tree.levels[li]!.dims)
    }
  })
```

保留该 describe 里原有的两个用例：「编译 → 合法 spec，KPI 指标固定到 total_*」（去掉其中对 table 的断言）与「品牌表下推 dimensions」（只断品牌表：`expect(dimsByTitle('品牌×指标')).toEqual([['system_book']])`，删掉对战区门店表的断言）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm exec vitest run domain/report-templates.test.ts`（cwd `modules/data`）
Expected: FAIL（`tree` 槽不存在；第 8 个槽仍是 `table`）

- [ ] **Step 3: 模板系统**

`report-templates.ts`：

1. import：`import { parseReportSpec, type HierarchyLevel, type PeriodSpec, type ReportSpec } from './report-spec'`
2. 类型：

```ts
export type TemplateChart = 'kpi' | 'line' | 'bar' | 'table' | 'ai_text' | 'hierarchy_table'

/** 层级槽的一层（P2）：与 spec 的 `HierarchyLevel` 同字段，度量列用槽位键引用指标。 */
export interface TemplateLevel {
  level: HierarchyLevel['level']
  dims: string[]
  measures: TemplateMeasure[]
  /** 同级排序的度量列下标（缺省保持服务端顺序）。 */
  sortBy?: number
  /** 窄屏只显示的度量列下标。 */
  mobileMeasures?: number[]
}
```

3. `TemplateSlot` 追加字段（放在 `measures?` 之后）：

```ts
  /**
   * 层级槽（P2，仅 chart='hierarchy_table'）：自上而下的树层，每层每个度量列按 key 取 metricId。
   * 槽自身的 key 不取值（列的必填性由每个 measure 声明）。
   */
  levels?: TemplateLevel[]
```

4. `compileTemplate`：
   - `known`：在 `if (slot.measures !== undefined) {…}` **之前**插入
     `if (slot.levels !== undefined) { for (const lv of slot.levels) for (const m of lv.measures) known.add(m.key); continue }`
   - `missing`：在宽表那条 `for` 循环里追加对 `slot.levels` 的同一判断：
     `for (const lv of slot.levels ?? []) missing.push(...lv.measures.filter((m) => m.required === true && (values[m.key] ?? '') === '').map((m) => m.key))`
   - panels 组装：在「多度量宽表（W1）」分支之前插入

```ts
    // 层级槽（P2）：每层每列按 key 取指标；任一层一列都解析不出 ⇒ 省略整个面板（不给一棵缺层的树）。
    if (slot.chart === 'hierarchy_table' && slot.levels !== undefined) {
      const toMeasure = (m: TemplateMeasure) => ({
        metricId: values[m.key]!, label: m.label,
        ...(m.format === undefined ? {} : { format: m.format }),
        ...(m.target === undefined ? {} : { target: m.target }),
        ...(m.colorSemantics === undefined ? {} : { colorSemantics: m.colorSemantics }),
      })
      const levels = slot.levels.map((lv) => ({
        level: lv.level, dims: lv.dims,
        measures: lv.measures.filter((m) => (values[m.key] ?? '') !== '').map(toMeasure),
        ...(lv.sortBy === undefined ? {} : { sortBy: lv.sortBy }),
        ...(lv.mobileMeasures === undefined ? {} : { mobileMeasures: lv.mobileMeasures }),
      }))
      if (levels.some((lv) => lv.measures.length === 0)) continue
      panels.push({ chart: 'hierarchy_table', title: slot.title ?? slot.label, levels, span: slot.span })
      continue
    }
```

5. 目标看板：`GOAL_DASH` 增补四个取数器，新增层级构建器，`goalDashboardSlots()` 的 `zone_store` 槽换成 `tree` 槽，`GOAL_DASHBOARD_VALUES` 的树部分由构建器产出：

```ts
/** 目标看板的指标 id（约定：breakdown 的各层指标；目标值在独立命名空间 goal_target）。 */
const GOAL_DASH = {
  total: (m: string) => `lemeng:goal:monthly_store_breakdown_total_${m}`,
  store: (m: string) => `lemeng:goal:monthly_store_breakdown_store_${m}`,
  storeTarget: (m: string) => `lemeng:goal_target:monthly_store_breakdown_store_${m}`,
  warZone: (m: string) => `lemeng:goal:monthly_store_breakdown_war_zone_${m}`,
  warZoneTarget: (m: string) => `lemeng:goal_target:monthly_store_breakdown_war_zone_${m}`,
  regionL2: (m: string) => `lemeng:goal:monthly_store_breakdown_region_l2_${m}`,
  regionL2Target: (m: string) => `lemeng:goal_target:monthly_store_breakdown_region_l2_${m}`,
}

/**
 * 层级树的一层（P2）：13 个度量列 = legacy 的 12 列 + 出库毛利（平台保留）。
 * 同时产出该层的槽位（键）与槽位默认值（键 → 指标 id），两者不可能漂移。
 * 各层列头/格式必须一致（写侧 HIERARCHY_MEASURE_SHAPE）⇒ 列定义只写这一份。
 */
function goalTreeLevel(
  level: TemplateLevel['level'], dims: string[], prefix: string,
  actual: (m: string) => string, target: (m: string) => string,
): { level: TemplateLevel; values: Record<string, string> } {
  const values: Record<string, string> = {}
  const col = (
    key: string, label: string, format: 'currency' | 'number' | 'percent', id: string,
    more: { required?: boolean; target?: number; colorSemantics?: 'target' } = {},
  ): TemplateMeasure => {
    values[`${prefix}_${key}`] = id
    return { key: `${prefix}_${key}`, label, format, ...more }
  }
  const measures = [
    col('sale_target', '销售目标', 'currency', target('sale'), { required: true }),
    col('sale_actual', '销售金额', 'currency', actual('sale_actual')),
    col('sale_rate', '销售完成率', 'percent', actual('sale_rate'), { target: 1, colorSemantics: 'target' }),
    col('delivery_target', '配送目标', 'currency', target('delivery')),
    col('delivery_actual', '配送金额', 'currency', actual('delivery_actual')),
    col('delivery_rate', '配送完成率', 'percent', actual('delivery_rate'), { target: 1, colorSemantics: 'target' }),
    col('daily_sale', '当日销售金额', 'currency', actual('daily_sale_actual')),
    col('daily_delivery', '当日配送金额', 'currency', actual('daily_delivery_actual')),
    col('remaining_daily_sale_target', '剩余日均销售目标', 'currency', actual('remaining_daily_sale_target')),
    col('remaining_daily_delivery_target', '剩余日均配送目标', 'currency', actual('remaining_daily_delivery_target')),
    col('delivery_sale_ratio_target', '配销比目标', 'percent', actual('delivery_sale_ratio_target')),
    col('delivery_sale_ratio', '配销比', 'percent', actual('delivery_sale_ratio')),
    col('outbound_profit', '出库毛利', 'currency', actual('outbound_profit_actual')),
  ]
  return {
    level: { level, dims, measures, sortBy: 2, mobileMeasures: [2, 5, 6] },
    values,
  }
}

const GOAL_TREE = [
  goalTreeLevel('war_zone', ['region_l1'], 't_wz', GOAL_DASH.warZone, GOAL_DASH.warZoneTarget),
  goalTreeLevel('region_l2', ['region_l1', 'region_name'], 't_rl', GOAL_DASH.regionL2, GOAL_DASH.regionL2Target),
  goalTreeLevel('store', ['region_l1', 'region_name', 'system_book', 'branch_num'], 't_st', GOAL_DASH.store, GOAL_DASH.storeTarget),
]
```

`goalDashboardSlots()` 的返回数组里，`zone_store` 那一项整体替换为：

```ts
    {
      key: 'tree', label: '门店战区', chart: 'hierarchy_table', title: '门店战区', span: 24,
      levels: GOAL_TREE.map((lv) => lv.level),
    },
```

`GOAL_DASHBOARD_VALUES` 改为（6 个 KPI 键与 7 个品牌键原样保留，删掉 8 个 `z_*` 键）：

```ts
export const GOAL_DASHBOARD_VALUES: Readonly<Record<string, string>> = {
  sale_rate: GOAL_DASH.total('sale_rate'),
  delivery_rate: GOAL_DASH.total('delivery_rate'),
  outbound_amt_rate: GOAL_DASH.total('outbound_amt_rate'),
  outbound_profit_rate: GOAL_DASH.total('outbound_profit_rate'),
  delivery_sale_ratio: GOAL_DASH.total('delivery_sale_ratio'),
  outbound_margin: GOAL_DASH.total('outbound_margin'),
  brand_sale_target: GOAL_DASH.storeTarget('sale'),
  brand_sale_actual: GOAL_DASH.store('sale_actual'),
  brand_sale_rate: GOAL_DASH.store('sale_rate'),
  brand_delivery_actual: GOAL_DASH.store('delivery_actual'),
  brand_delivery_sale_ratio: GOAL_DASH.store('delivery_sale_ratio'),
  brand_outbound_profit: GOAL_DASH.store('outbound_profit_actual'),
  brand_outbound_margin: GOAL_DASH.store('outbound_margin'),
  ...Object.assign({}, ...GOAL_TREE.map((lv) => lv.values)),
}
```

模板 `goal_dashboard_p1` 的 `description` 改为 `'6 张达成率 KPI + 品牌×指标 + 门店战区层级树（战区 → 小区 → 门店）；对齐 data-analysis 目标看板。'`。

- [ ] **Step 4: 全绿 + 提交**

```bash
cd modules/data && pnpm exec vitest run domain/report-templates.test.ts domain/report-spec.test.ts && cd ../..
pnpm exec vitest run --dir scripts          # goal-period-report.test.mjs 回归（8 面板 / schema 通过）
git add modules/data/domain/report-templates.ts modules/data/domain/report-templates.test.ts
git commit -m "feat(data): 模板层级槽位 + 目标看板战区门店升级为层级树 (#3123)"
```

---

### Task 9: 收尾（全量验证 / PR / 部署 / 真机验收）

**Files:**
- Create: `docs/superpowers/plans/2026-12-04-goal-dashboard-p2-acceptance.md`

- [ ] **Step 1: 全量门禁（两个分支各跑一遍）**

```bash
pnpm run typecheck && pnpm test
```

Expected: 全绿（与 CI 的 unit/gates/web/smoke 同口径；`describePg` 用例无 `DATABASE_URL` 时跳过，由 CI 跑）。

- [ ] **Step 2: 开两个 PR**

- PR A = Task 1 + Task 2 的提交，标题 `feat(goals): breakdown 当日/剩余日均列、level 表与层级树 L1 指标`，正文 `Refs #3123`，写明「合并后需在数据面机跑 `/opt/lemeng-sync.sh` + 物化 + 词表物化（见计划 Task 3）」。
- PR B = Task 4–8 的提交（基于含 PR A 的 main），标题 `feat(data): hierarchy_table 层级表面板与目标看板三级树`，正文 `Closes #3123`。
- 合并顺序：先 A 后 B。B 先部署也不会出事——每日的 `goal.period_report` 对已发布看板是 create-only 跳过，不会拿新模板去发。

- [ ] **Step 3: PR A 合并后执行 Task 3（数据面真机）**——Step 3 的三条对账 SQL 全部通过才继续。

- [ ] **Step 4: PR B 合并 → 应用单元自动部署 → 进容器确认新代码在位**

openship exec（`platform-core-shanhai` 的 server 容器）：

```sh
grep -c 'hierarchy_table' /app/modules/data/domain/report-spec.ts
grep -c 'GOAL_TREE' /app/modules/data/domain/report-templates.ts
```

Expected: 两行都 ≥ 1（验部署进容器 grep，不靠 HTTP 探活）。

- [ ] **Step 5: 重发两张看板**

```sh
cd /app && pnpm exec tsx scripts/goal-period-report.mjs --apply --template goal_dashboard_p1 --republish
```

Expected: 「目标看板 · 2026-11」「目标看板 · 2026-12」两条都是 `published`，`GOAL_PERIOD_REPORT_DONE … rc=0`。

- [ ] **Step 6: 浏览器真机验收（web-access skill，CDP 进用户浏览器；只开自己的后台 tab，结束关闭）**

前置：`node "/Users/duo/.claude/skills/web-access/scripts/check-deps.mjs"` 通过，并在回复里展示 skill 要求的风险须知。

| # | 动作 | 通过判据 |
|---|---|---|
| 1 | 新 tab 打开 `https://platform.shanhaiyiguo.com/r/c828e2f2-04d8-400f-bba3-29abe90c4d45` | 页面标题「目标看板 · 2026-12」；无 `.ant-alert-error` / `.ant-alert-warning` |
| 2 | 读 DOM：`document.querySelector('[data-testid="hierarchy-table"] tbody')` | 首屏只有战区行（≤ 4 行），按销售完成率降序；每行有「展开」按钮 |
| 3 | 读网络：`performance.getEntriesByType('resource').filter(e => e.name.includes('/query/batch'))` | 全部 `responseStatus === 200`；首屏 3 个 batch（层级首层 13 条 ⇒ 12+1，品牌表 7 条 ⇒ 1） |
| 4 | 点第一个战区的「展开」，再点第一个小区的「展开」 | 依次出现小区行、门店行（缩进逐级加深）；门店行带品牌弱化前缀与店名 |
| 5 | 逐格对数：取某个战区行的「销售金额」「销售完成率」「当日销售金额」，对照下面的 SQL | 金额容差 0.01、比率容差 0.0001 |
| 6 | 合计自洽：全部展开后数门店行数 | = 239（与 `mart_goal_breakdown` 2026-12 store 行数一致） |
| 7 | `/screenshot` 留证 | 截图落在 `/tmp/p2-tree.png` |
| 8 | 窄屏 | proxy 不能模拟视口 ⇒ **不做真机**，以 `HierarchyTable.test.tsx` 的窄屏用例为准，并在验收文档如实写明 |

Step 5 的对照 SQL（应用单元 server 容器，node + pg 连 `DATA_WAREHOUSE_URL`）：

```sql
select region_l1, round(sum(sale_actual), 2) sale, round(sum(sale_actual) / nullif(sum(target_sale), 0), 4) rate,
       round(sum(daily_sale_actual), 2) daily_sale, min(sale_data_day) as data_day
from mart_goal_breakdown
where period = '2026-12' and level = 'war_zone'
group by 1 order by 3 desc;
```

- [ ] **Step 7: 关闭自己开的 tab**

```bash
curl -s "http://localhost:3456/close?target=<Step 6 的 targetId>"
```

- [ ] **Step 8: 写验收文档并开 docs PR**

Create `docs/superpowers/plans/2026-12-04-goal-dashboard-p2-acceptance.md`，五节全填实测值（不留空节）：

1. **交付物**：PR 号、生产部署版本、61 条 breakdown 指标、两张看板的新 `published` 版本号。
2. **数据面真机**：`/opt/lemeng-sync.sh` 的 `SYNC_OK n/n`；goals 域 dbt 测试逐条 PASS 名单；层级行数（2026-12：store 239 / region_l2 32 / war_zone 12 / total 1）。
3. **口径差异表**（与 legacy 逐项）：当日 = 最新完整日 vs legacy 今天至今；其余 11 列口径一致；新列对账结果（Task 3 Step 5 的三条 SQL 输出）。
4. **页面验收**：Task 9 Step 6 表格 1–7 的逐项结果 + 截图路径；写明「窄屏未做真机，以组件测试为准」。
5. **已知边界**：完成率是绝对达标着色（相对进度三色在 P3）；目标类列不跨层守恒（legacy 数据本身如此）；封版无 as-of；`outbound_profit` 无品类过滤（63.16 差异仍在）。

```bash
git add docs/superpowers/plans/2026-12-04-goal-dashboard-p2-acceptance.md
git commit -m "docs(goals): P2 层级树真机验收 (#3123)"
```

- [ ] **Step 9: 沉淀**

- 记忆（`~/.claude/projects/-Users-duo-mytechcode-platform-core/memory/`）：新建 `report-wide-table-dims-and-batch-limit.md`（多度量表 `dims` 即服务端分组；`/query/batch` 上限与分片；层级表按层加载），并在 `MEMORY.md` 加索引行。
- WeKnora：把「脚本验接口 ≠ 页面验收——P1b 两个真缺陷都是浏览器里才发现的」写成一条经验（先 hybrid-search 查重，命中则更新原条目）。
