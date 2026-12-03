# goals 模块（目标层薄控制面）

正典：`docs/superpowers/specs/2026-11-23-goal-plan-vs-actual-platform-design.md` **D13**。
计划：`docs/superpowers/plans/2026-12-03-goal-zero-code-scheme-period.md`（F0）。

## 边界

- **只存**目标方案（`goal_scheme`）与目标期（`goal_period`）、发布就绪、目标级审计；
- **不存**目标值（forms 提交）、**不渲染**报表（data 报表模板/实例）、**不投递**通知（notify 规则）；
- canonical 达成关系与编译器在数据面 `dbt/models/goals/`，不是模块代码；
- 跨模块编排在 host（`apps/server`），模块不反向调 forms/data/notify。

## 三同

`manifest.id = goals`、DB schema `goals`、API 前缀 `/api/modules/goals`。
新增路由必须同步 `manifest.yaml` 的 `api.internal`，装载期双向核对会挂。

## F0 进度

- [x] F0.0 脚手架：manifest / index / 001 schema / 模块声明测试
- [x] F0.1 `goal_scheme`、`goal_period`、`goals.v_goal_scheme` + 域校验 + 宿主 `GoalReferencePort`
- [x] F0.2 多周期守卫：现有 per-scheme 模型已以 `period` 为列、不写死月份；新周期只加数据。
  canonical「多方案一份关系」重构**不做**——新方案按 D13 是一次性平台扩展，不是零代码目标。
