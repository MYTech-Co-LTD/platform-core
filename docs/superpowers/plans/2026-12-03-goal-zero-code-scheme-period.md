# 目标件零代码泛化：方案 / 期拆分 + canonical 关系 实施计划

> 设计正典：`docs/superpowers/specs/2026-11-23-goal-plan-vs-actual-platform-design.md` **D13**（2026-12-03 人审同意）。
> 现状：C 期试点已跑通（`goals.yml` + 每 goal 一份 mart + 4 条 L1 + 模板；山海仅 1 条测试目标、无报表实例）。
> 本计划把试点收敛成「**每方案一份 canonical 关系，period 是列；每期一张报表实例**」，验收「新周期零代码」。

## Goal

新增一个目标**周期**（如 2026-12）时：只开轮、填目标值、生成该期报表——**不新增模型/指标/模板/规则/job，不改仓库、不部署**。

## Architecture

- **目标方案**（少变）：固定目标字段 + 维度 + 实际值映射，版本化；
- **目标期**（每期）：`period` + 收集轮次 + 状态；
- **canonical 关系**：每方案一份长表，`scheme_key, period, bizday, 维度…, metric_key, target, actual, rate, pace, data_status, org`；
- **指标**：每方案固定（rate/pace × 指标），薄声明引用 canonical 关系，周期不产生新指标；
- **报表**：每方案一张模板；每期一张实例（period 写死），复用模板与指标；
- **编排**：host（`apps/server`）负责草案包与期报表生成；data 模块只拥有方案/语义，不反向调 forms/notify。

## Global Constraints

- 不改报表引擎的 target 语义；不加目标专用图型/告警通道/指标存储。
- 新**方案**首次接入=平台能力扩展（走 PR）；新**周期**=零代码（验收口径）。
- 一个物化 job、一个日报 job 循环方案×期；不按周期建 job，不按目标建 OO 规则。
- 迁移幂等；平台 DB 与数据面 DB 分清；`load_log.max_bizday` 不可用于周期关系（freshness 用 `materialized_at` + 上游 actuals）。
- 现有试点（2026-11 / 门店 153）在迁移期间保持可用，不重写历史。

## 波次

- **F0**：方案/期对象 + canonical 关系（period 为列）+ 迁移试点。
- **F1**：期闭环（轮次 → 物化 → 期报表实例 → 日报 period-aware）。
- **F2**：方案版本化 + host 草案包/发布编排 + agent 面。
- **F3**：新鲜度/质量上下文；封版 as-of（可选，另裁）。

---

## Task F0.1：方案 / 期对象

**Files**
- Create: `modules/data/migrations/0XX_goal_scheme.sql`（编号以落地时最大号 +1；幂等）
- Create: `modules/data/domain/goal-scheme.ts` + `.test.ts`
- Modify: `modules/data/manifest.yaml`（权限码 / 路由声明）
- Modify: `modules/data/routes/*`（scheme CRUD / period CRUD）

**对象（最小）**
```sql
create table if not exists data.goal_scheme (
  org text not null,
  key text not null,              -- 如 monthly_store_sale
  version integer not null default 1,
  label text not null,
  period_kind text not null check (period_kind in ('month')),
  dimensions text[] not null,
  target_source jsonb not null,   -- { form_def, value_fields: { metric_key: field } }
  actuals jsonb not null,         -- { metric_key: metric_id }
  status text not null default 'draft' check (status in ('draft','published','retired')),
  owner_dept text,
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (org, key, version)
);

create table if not exists data.goal_period (
  org text not null,
  scheme_key text not null,
  period text not null,           -- YYYY-MM
  round_id text,                  -- forms.collection_round（不建外键，跨模块引用）
  state text not null default 'open' check (state in ('open','closed')),
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (org, scheme_key, period)
);
```

**校验**
- `target_source.form_def` 必须已发布且 `dataPlane.analytics`（或 legacy `enabled`）为真；
- `value_fields` 的字段必须在表单契约 `dataPlane.fields` 内；
- `actuals` 的 metric id 必须是本租户可见指标（复用 `loadMergedCatalog`）；
- `dimensions` 必须在各 actual 指标 grain 内。

- [ ] 写失败测试：字段不存在 / 表单未开分析面 / 指标不可见 / 维度越界 → 拒。
- [ ] 实现存储与域校验；迁移幂等。
- [ ] 跑 `pnpm vitest run modules/data/domain/goal-scheme.test.ts` + `pnpm smoke`。

**验收**：同一方案下可建多个 period；period 不改方案版本。

---

## Task F0.2：canonical 关系（period 为列）

**Files**
- Modify: `dbt/models/goals/*`（由「每 goal 一份 mart」改为「每方案一份 canonical 长表」；保留 stg 摊平）
- Modify: `scripts/gen-goal-achievement.mjs` + `.test.mjs`（读方案定义，不读 period 列表）
- Modify: `dbt/semantics/l1_metrics.yml`（指标改为引用 canonical 关系；列集固定）
- Regenerate: `deploy/data-plane.lock`、契约/生成物

**形状**
```
staging.goal_achievement(
  org, scheme_key, period, bizday, system_book, branch_num,
  metric_key, target, actual, rate, pace, data_status
)
```

- 段①：forms parquet 摊平（period × 维度 × 目标字段）；
- 段②：PG 原生 join actuals marts + 日期 spine + `data_status`；
- **不按 period 生成模型**；一个模型覆盖所有期；
- `period` 是行维度，`bizday` = 周期首日（查询日期参数仍用它）。

- [ ] 先跑双跑对照：新 canonical 关系 vs 现 `mart_goal_achievement__monthly_store_sale`，2026-11 逐行一致。
- [ ] 迁移试点：保留旧模型一个版本周期（读旧写新），报表切到新关系后再退役。
- [ ] `gen-goal-achievement --check` 字节一致；`check-data-models` / lock 门禁绿。
- [ ] 真机：2026-11 数值不变；新增 2026-12 一行数据只改数据、不改模型。

**验收**：新增 period 不产生新 dbt 文件；同一关系同时含 2026-11/2026-12。

---

## Task F1.1：期闭环（轮次 → 物化）

- 期创建时绑定 `round_id`（`value_grid`，名单从维度锚同步）；
- 提交后失效运营统计缓存；物化 job 循环已发布 scheme × open period；
- 负对照：未开轮 / 非 open / 未录门店 / target=0。

**验收**：开 2026-12 轮 → 录 10 店 → 次日 canonical 关系 10 行；无新增 job/模型。

---

## Task F1.2：期报表实例生成

**Files**
- Create: host `apps/server/src/goal-report-package.ts`（调 data 报表域函数，不回调 HTTP）
- Modify: `apps/server/src/scheduler/registry.ts`（一个期报表生成 job，或复用 `goal.daily_push` 后的步骤）

- 用 `goal_achievement` 模板 + 方案固定指标 id 起草；`period` 写入实例 args；
- 报表页门非空（未发布）；agent/人发布；
- 同一 period 幂等：已存在则返回，不重复建。

**验收**：2026-12 只新增一张报表实例；模板/指标 id 复用 2026-11。

---

## Task F1.3：日报 period-aware

- `scripts/goal-daily-push.mjs` 改为读 canonical 关系 + 当前 period，不读 `goals.yml`；
- 一个 job 循环方案×期；每方案每天一条事件（无目标行则跳过并可见）；
- 收件人/模板仍走 notify 规则。

**验收**：2026-12 有目标后日报送达；空期跳过不报错。

---

## Task F2.1：方案版本化

- 新字段/新 actual 映射 = 新 `version`；旧 period 继续按旧版本解释；
- canonical 关系带 `scheme_version`，或按版本拆关系（另裁；优先单表加列）；
- 指标/报表按版本生成新 id 或保留旧 id（不得静默改旧口径）。

**验收**：给方案加一个目标字段，旧期报表不变，新期可用新字段。

---

## Task F2.2：host 草案包 / 发布编排

- 一个 `GoalPackageService`：方案 + 轮次 + 指标声明 + 报表草案 + monitor 规则 + notify 规则；
- 每成员过自己的发布门；目标 `active` 需成员就绪；成员下线 → `degraded`；
- 幂等键 `(org, scheme_key, version)`；包级审计。

**验收**：agent 起草 → 人一次审阅/发布；无跨模块 HTTP 回调；无新表单/报表/通知 UI。

---

## Task F3：新鲜度 / 质量（通用件，目标为首个消费者）

- canonical 关系的 freshness 契约：`actual_relations` + `build_relation` + `max_build_age_minutes`；
- 报表 context：实际值水位 / 目标覆盖 / 构建时刻；`data_status` 对已结束日比较；
- as-of/封版：轮次 `closed_at` 随提交出湖（可选，另裁）。

---

## 验收总表（F0–F2）

1. 2026-12 新周期：只新增 period/轮次/目标值/一张报表实例；`git status` 干净；无部署；
2. 2026-11 试点数据与报表保持可用；
3. 指标/模板/规则不随周期增殖（数量恒定）；
4. 日报按期间出数，空期可见跳过；
5. 负对照：跨租户不可见、部门门分母收缩、target=0 ⇒ NULL。

## 明确不做

- 每周期/每目标生成 dbt 模型或 job；
- data 模块反向调用 forms/notify；
- 每目标建 OO 告警规则；
- 目标专用报表引擎/通知通道/指标存储；
- 新方案本身零代码（仍是平台能力扩展，走评审）。
