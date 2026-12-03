# 比率指标聚合语义与报表呈现 实施计划

> 触发：目标 ALL 报表已上线，但比率指标只能放 table（`KPI_NOT_TOTALABLE` / `CHART_REQUIRES_ADDITIVE`），
> 与 data-analysis 的 KPI 卡 + 节奏折线呈现不一致。本波补**语义层通用能力**，不做目标专用补丁。
> 正典：`docs/architecture.md` §2.5（指标/查询）、`docs/superpowers/plans/2026-11-13-report-platform-roadmap.md`（R2/R3）。

## Goal

比率指标（`ratio: { numerator, denominator }`）可以合法进入 KPI / bullet / line：
- 合计 = `Σ分子 / Σ分母`（不是 `Σrate`）；
- 折线/柱状 = 每个 x 点各自 `Σ分子 / Σ分母`；
- table 行为不变（现状已允许）。

## Architecture

现状：
- L1 `ratio:` 声明由 `sync-data-semantics.mjs` 编译成 `select sum(num)/nullif(sum(den),0) as value, …`，
  但 `data.metrics` 只存 `select_sql`，**分子/分母表达式丢失**；
- `authz.ts` 的合计路径统一 `SELECT sum(value)` ⇒ 对比率是把各粒度的比率相加，错；
- `report-scope.ts` 对 `totalable=false` 一律拒 KPI/line。

方案：
1. `data.metrics` 新增 `ratio jsonb`（`{numerator, denominator}`），由 sync 从 L1 声明物化；
2. `MetricRow`/`MetricDef` 暴露 `ratio`；
3. `authorize` 生成两套 SQL：
   - 明细/单点：沿用 `select_sql`（每粒度 value）；
   - **ratio 合计**：`select sum(<numerator>) / nullif(sum(<denominator>),0) from <relation> where <filters>`；
   - ratio 按维度分组：`select dims, sum(num)/nullif(sum(den),0) from relation … group by dims`；
4. `report-scope`：`aggregate='ratio'`（由 ratio 存在派生）放开 KPI/bullet/line；仍拒 `Σrate` 语义的 table 合计；
5. 报表模板：`goal_achievement` / `goal_achievement_all` 恢复 KPI 卡与节奏折线（复用槽位，不改渲染器）。

## Global Constraints

- 只对**声明了 ratio 的指标**生效；普通可加指标路径逐字节不变。
- 不改任何数据口径（`net_sales` 仍是平台正式口径）。
- 合计必须下推到 SQL；禁止前端/外层对 rate 再求和。
- 迁移幂等；`ratio` 缺席 = 非 ratio 指标（向后兼容）。
- 空分母 → `NULL`（不产出 0/0）。

## 波次

- **R1 元数据**：migration + sync + MetricRow/MetricDef + 测试。
- **R2 查询**：authorize ratio 合计/分组 + query-service 测试。
- **R3 呈现**：report-scope 放开 + 模板 KPI/line + 发布门测试。
- **R4 验收**：ALL 目标报表 KPI/折线与 table 数字一致；3120 报表不回归。

---

## Task R1.1：`data.metrics.ratio` 元数据

**Files**
- Create: `modules/data/migrations/0XX_metric_ratio.sql`（编号以落地时最大号 +1；`add column if not exists ratio jsonb`）
- Modify: `modules/data/domain/metric-store.ts`（ROW_COLUMNS / toMetricRow / upsertL1Metric 写 ratio）
- Modify: `scripts/sync-data-semantics.mjs`（从 L1 `ratio` 派生 `ratio` 字段；无 ratio = null）
- Test: `modules/data/domain/metric-store.test.ts` / `scripts/sync-data-semantics.test.ts`

**形状**
```json
{ "numerator": "sum(mart.actual_sale)", "denominator": "sum(mart.target_sale)" }
```

- [ ] 失败测试：ratio 指标写入后回读 `ratio` 与 YAML 逐字一致；非 ratio 指标为 null。
- [ ] 实现；迁移幂等；`sync --check` 绿。
- [ ] 跑 `pnpm --filter data test` 相关用例 + `node scripts/sync-data-semantics.mjs --check`。

---

## Task R2.1：authorize 的 ratio 合计/分组

**Files**
- Modify: `modules/data/domain/authz.ts`（`buildSlicedPlan` / `authorizeCore`）
- Test: `modules/data/domain/authz.test.ts`

**规则**
- `metric.ratio !== null`：
  - `wantTotal` / `dimensions=[]` ⇒ `SELECT sum(<num>) / nullif(sum(<den>),0) AS total FROM <relation> WHERE <filters>`
  - 指定维度 ⇒ `SELECT dims, sum(<num>)/nullif(sum(<den>),0) AS value … GROUP BY dims`
  - 明细形态仍用 `select_sql`（逐粒度 value）
- 非 ratio 指标：现有 `sum(value)` 路径**逐字节不变**。
- 掩码/主体/参数过滤仍由同一 `inner` WHERE 承担；分子/分母列必须经过同一掩码展开。

- [ ] 失败测试：ratio 两行 (10/100, 20/100) ⇒ total 0.15，不是 0.30；分组同理；空分母 NULL。
- [ ] 实现；普通指标回归锁不变。
- [ ] 跑 `pnpm --filter data exec vitest run domain/authz.test.ts domain/query-service.test.ts`。

---

## Task R3.1：report-scope 放开 ratio KPI/line

**Files**
- Modify: `modules/data/domain/report-scope.ts`
- Test: `modules/data/domain/report-scope.test.ts`

**规则**
- `aggregate='ratio'`（由 `metric.ratio !== null` 派生）：
  - KPI / bullet：允许；要求无非时间维度（或报表期间已固定）；
  - line / bar：允许；按时间维度分组，逐点 ratio；
  - table：现状不变；
- 非 ratio 的 `totalable=false`：仍拒（不动既有安全面）。

- [ ] 失败测试：ratio KPI 发布通过；普通非可加 KPI 仍 400。
- [ ] 实现；既有 `KPI_NOT_TOTALABLE` 用例保持通过（针对非 ratio）。
- [ ] 跑 `pnpm --filter data exec vitest run domain/report-scope.test.ts`。

---

## Task R3.2：目标模板恢复 KPI / 折线

**Files**
- Modify: `modules/data/domain/report-templates.ts`（`goalAchievementSlots`：achievement/progress 改回 KPI，rhythm 改回 line）
- Test: `modules/data/domain/report-templates.test.ts`
- Modify: `scripts/goal-period-report.mjs`（无需改；模板复用）

- [ ] 模板测试：KPI/line slot 形状；compileTemplate 产出的 spec 过 ReportSpec schema。
- [ ] 真机：已有 ALL 报表用 `upsert` 重写 spec 并发布；KPI 值 = Σactual/Σtarget；折线逐点 ratio。
- [ ] 3120 单品牌报表同步重发，不回归。

---

## Task R4：验收

- [ ] 2026-12 ALL 报表：KPI 销售达成率/配送达成率/时间进度 = mart 合计 ratio（4.23% / 4.71% / 9.68%）；
- [ ] 节奏折线按 bizday 逐点 ratio，与按日 mart 聚合一致；
- [ ] 3120 报表：KPI/line 与 table 数字一致，旧 URL 不回归；
- [ ] 发布门负对照：把普通非可加指标放 KPI 仍 400；
- [ ] 记录真机验收（北京时间）到 `docs/superpowers/plans/2026-12-03-ratio-aggregation-acceptance.md`。

## 不做

- 不改报表渲染器/图型；
- 不对 `totalable=false` 做通用放开（只认显式 ratio）；
- 不引入任意表达式/前端求和；
- 不改任何指标口径。
