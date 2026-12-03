# 目标 console（第一版：只读 + 期开关）设计

> 日期：2026-12-04
> 关联：`2026-11-23-goal-plan-vs-actual-platform-design.md`（D13：goals = 薄控制面）、
> `2026-12-03-goal-zero-code-scheme-period.md`（F0/F1）、`docs/design/console-ui-conventions.md`。
> 状态：待评审。

## 背景

`modules/goals` 已有方案/期对象与 API，但没有 `console/`，所以控制台里看不到「目标」模块。
目标报表在「数据分析 → 报表」里，用户无法从一处看到「有哪些目标方案、各期开到哪、去哪填报/看报表」。

## 目标

给 goals 模块加一个 console 页面：

1. 看得到所有目标方案与各期状态；
2. 在页面上**新建期**、**关闭期**；
3. 每期一键直达「填报」与「目标报表」。

## 非目标（第一版不做）

- 方案的新建/编辑/发布：新方案是平台一次性扩展（D13），仍走 API/PR，不做工程配置表单。
- 目标值录入：复用表单模块，不在本页做。
- 报表生成：仍由 `goal.period_report` job + `goal-period-report.mjs` 负责。
- 期关闭的业务拦截：当前后端没有「关闭后禁止填报」的语义，本版只表达状态，不承诺拦截。
- 通知/审批：不在本版。

## 交互设计

菜单：业务组一级「目标」，路径 `/console/goals`，icon `DashboardOutlined`（壳侧已登记），`goals:view` 可见。

页面骨架用 `ConsolePage`（宿主渲染标题），一句话说明 + 唯一主操作「新建期」。

### 方案表（只读）

| 列 | 来源 |
|---|---|
| 名称 | `GET /api/modules/goals/schemes` → `label` |
| 账套/门店维度 | `dimensions`（`branch_num` / `system_book, branch_num` 显示为人话） |
| 目标来源 | `targetSource.formDef`（表单资产 id，直接展示；不在本页拉表单标题） |
| 实际指标 | `Object.keys(actuals)`（如「销售、配送」） |
| 状态 | `draft` / `published` / `retired` |
| 更新时间 | `updatedAt` |

无写操作；行数少，不做搜索与分页。

### 期表

| 列 | 说明 |
|---|---|
| 方案 | `schemeKey` → 方案 label |
| 期 | `YYYY-MM` |
| 状态 | 进行中 / 已结束 |
| 关闭时间 | `closedAt` |
| 操作 | 「填报」「查看报表」；`goals:manage` 多「关闭期」 |

- 「填报」→ `/console/forms/fill/<targetSource.formDef>`（`forms:view` 才显示）。
- 「查看报表」→ 先取数据模块 `GET /api/modules/data/reports`，按标题
  `目标达成 · <scheme.label> · <period>` 精确匹配，命中则 `/r/<report.id>` 新标签打开；
  未命中显示禁用态「报表未生成（每期由定时任务生成）」。
- 「关闭期」二次确认；文案：「该期标记为已结束；历史报表与填报入口仍保留」，不写「禁止填报」。
- 空态：
  - 无方案：「还没有目标方案。目标方案由平台接入，新方案需要走平台扩展。」
  - 无期：「还没有目标期。点右上角「新建期」开第一个月。」

### 新建期

弹窗字段：

- 方案：下拉，只列 `status=published` 的方案；
- 期：月份选择（默认下一个月），提交 `YYYY-MM`。

提交 `POST /api/modules/goals/periods`：

- 201 → 先刷新列表，再 `message.success`；
- 409 `PERIOD_EXISTS` → 行内提示「该方案这个月已经开过了」；
- 其他错误 → 可行动文案（重试 / 联系管理员）。

## 架构

- 新增 `modules/goals/console/index.tsx`（页面组件）与测试；不放业务状态，所有数据来自现有 API。
- `modules/goals/manifest.yaml` 增加 `frontend.console` 一项：
  `/console/goals`、`title: 目标`、`scope: goals:view`、`entry: ./console/index.tsx`。
- `apps/web/src/console-registry.gen.ts` 由 `scripts/gen-console-registry.mjs` 重新生成（生成物进 git）。
- **不新增后端端点**：复用 `GET /schemes`、`GET /periods`、`POST /periods`、`POST /periods/:schemeKey/:period/close`。
- 跨模块只读调用只在**前端**发生（forms 填报深链、data 报表列表），不新增模块间 DB 依赖；
  先例：`modules/aftersales/console/stores` 调 `/api/modules/data/brands`。

## 权限

- 页面入口：`goals:view`；新建期/关闭期：`goals:manage`。
- 填报链接：`forms:view`；报表链接：`data:query`。
- 入口显隐只影响菜单/按钮，API 门卫才是真闸（manifest `api.internal` 不变）。
- 上线后需把 `goals:view/manage` 授给对应角色，菜单才会出现；授权动作由管理员执行，
  文档只写「在 Casdoor 角色/权限里授予」，不写具体凭据。

## 错误与加载

- 首次加载整页 `Spin`；两个列表并行请求，任一失败显示错误卡片 + 重试按钮，不白屏。
- 报表列表请求失败不阻塞主表：报表链接显示禁用态「暂时查不到报表」。
- 写操作按钮在请求期间 `loading`，禁止重复提交。

## 测试

- `modules/goals/console/*.test.tsx`：方案/期渲染、空态、新建期成功/409、关闭期确认、报表未生成禁用态。
- `scripts/gen-console-registry` 生成物包含 goals 条目；registry 测试通过。
- 模块 manifest 测试（路由/声明双向核对）保持绿。
- 真机验收：目标菜单可见 → 新建一个测试期 → 填报链接可达 → 报表链接打开对应报表 → 关闭期。

## 风险与边界

- 报表标题是**约定**（`goal-period-report.mjs` 的 `reportTitle`）：本页按同一约定匹配；
  若将来改标题，需要同步改这里（两边都引用同一段文案规则，测试钉住）。
- 页面不展示目标值/达成数字（那是报表的职责），避免第二套口径。
