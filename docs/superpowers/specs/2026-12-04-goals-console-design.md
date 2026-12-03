# 目标 console（第一版：只读方案/期 + 新建期）设计

> 日期：2026-12-04（评审修订：2026-12-04）
> 关联：`2026-11-23-goal-plan-vs-actual-platform-design.md`（D13：goals = 薄控制面）、
> `2026-12-03-goal-zero-code-scheme-period.md`（F0/F1）、`docs/design/console-ui-conventions.md`。
> 状态：待评审。

## 背景

`modules/goals` 已有方案/期对象与 API，但没有 `console/`，所以控制台里看不到「目标」模块。
目标报表在「数据分析 → 报表」里，用户无法从一处看到「有哪些目标方案、各期开到哪、去哪填报/看报表」。

## 目标

给 goals 模块加一个 console 页面：

1. 看得到所有目标方案与各期状态；
2. 在页面上**新建期**；
3. 每期一键直达「填报」与「目标报表」。

## 非目标（第一版不做）

- 方案的新建/编辑/发布：新方案是平台一次性扩展（D13），仍走 API/PR。
- 目标值录入：复用表单模块，不在本页做。
- 报表生成：仍由 `goal.period_report` job + `goal-period-report.mjs` 负责。
- **关闭期**：`closed` 状态目前没有任何消费方（不拦填报、不冻结目标），页面不提供该动作；
  等有明确消费语义（冻结填报/冻结目标修改）再加。
- 通知/审批：不在本版。

## 交互设计

菜单：业务组一级「目标」，路径 `/console/goals`，icon `DashboardOutlined`（壳侧已登记），`goals:view` 可见。

页面骨架用 `ConsolePage`（宿主渲染标题），一句话说明 + 唯一主操作「新建期」。

### 方案表（只读）

| 列 | 来源 |
|---|---|
| 名称 | `GET /api/modules/goals/schemes` → `label` |
| 账套/门店维度 | `dimensions`（`branch_num` / `system_book, branch_num` 显示为人话） |
| 目标来源 | `targetSource.formDef`（表单资产 id，直接展示） |
| 实际指标 | `Object.keys(actuals)`（如「销售、配送」） |
| 状态 | `draft` / `published` / `retired` |
| 更新时间 | `updatedAt` |

无写操作；行数少，不做搜索与分页。

### 期表

| 列 | 说明 |
|---|---|
| 方案 | `schemeKey` → 方案 label |
| 期 | `YYYY-MM` |
| 状态 | 进行中 / 已结束（本期不提供关闭动作，历史数据可能已有 closed） |
| 报表 | `reportId` 有值 ⇒ 「查看报表」→ `/r/<reportId>`；null ⇒ 禁用「报表未生成」 |
| 操作 | 「填报」→ `/console/forms/fill/<targetSource.formDef>` |

链接三态必须分开：

- **未生成**：`reportId === null`，禁用态，tooltip「报表由每天 01:50 的任务生成」；
- **无权限**：session 无 `data:query`（报表）或 `forms:view`（填报）⇒ 禁用并提示「没有查看权限」；
- **打开后 404/403**：目标页不做预检，`/r/<id>` 自己给错误页；目标页不把它伪装成「未生成」。

### 新建期

弹窗字段：

- 方案：下拉，只列 `status=published` 的方案；
- 期：月份选择（默认下一个月）。

规则：

- 允许补开历史月（回填真实存在）；不设硬性远端上限，只校验 `YYYY-MM`；
- 选历史月份时，提交前多一句提示「将补开历史期，不会自动补目标值」；
- 提交 `POST /api/modules/goals/periods`：
  - 201 → 先刷新列表，再 `message.success`，并给「去填报」按钮；
  - 409 `PERIOD_EXISTS` → 行内提示「该方案这个月已经开过了」；
  - 其他错误 → 可行动文案（重试 / 联系管理员）。

**创建期不会创建目标值/表单轮次**：页面在弹窗底部明确写「开期只是登记周期；目标值要去表单填报」，
成功后 CTA 直达填报表单，避免用户以为开期=可以开始填。

### 移动端

- 两张表都用 `Table` + `scroll={{ x: ... }}`，操作列不折行；
- 页头主操作与说明在窄屏纵向排列；
- 不新增移动端专用页（目标管理是低频配置动作）。

## 架构

### 报表绑定：存 id，不按标题解析

- 迁移 `modules/goals/migrations/003_goal_period_report.sql`：
  `alter table goals.goal_period add column if not exists report_id text;`
  （opaque 引用，不建跨 schema 外键。）
- `scripts/goal-period-report.mjs` 在创建/发布报表后回写：
  `update goals.goal_period set report_id = $3 where org=$1 and scheme_key=$2 and period=$3`；
  命中已发布报表的路径也要回填（幂等）。
- `GET /api/modules/goals/periods` 返回值增加 `reportId`。
- 旧期 `report_id is null` ⇒ 「报表未生成」；**不做标题兜底**，避免第二套解析。
- 前端**不再**调用 `/api/modules/data/reports`，消除跨模块全量 spec 拉取与标题契约。

### 其它

- 新增 `modules/goals/console/index.tsx`（页面组件）与测试；所有数据来自现有 goals API。
- `modules/goals/manifest.yaml` 增加 `frontend.console` 一项：
  `/console/goals`、`title: 目标`、`scope: goals:view`、`entry: ./console/index.tsx`。
- `apps/web/src/console-registry.gen.ts` 由 `scripts/gen-console-registry.mjs` 重新生成。
- 不新增其它后端端点；写操作只有 `POST /periods`。

## 权限与上线清单

页面入口 `goals:view`；新建期 `goals:manage`。

**上线必须按顺序完成，否则做完仍「看不到」**：

1. 部署包含 goals console 的版本（registry 重新生成 + web 构建）；
2. 确认租户的模块配置包含 `goals`（`config.modules`），模块停用则页面 404；
3. 在 Casdoor 的对应角色/权限里授予 `goals:view`（看页）与 `goals:manage`（新建期）；
4. 用实际账号验证：菜单出现 → 页面打开 → 新建期成功；
5. 填报链接还需 `forms:view`、报表链接还需 `data:query`；缺码时按禁用态显示，
   不把链接藏掉（否则页面看起来坏了一半）。

## 错误与加载

- 首次加载整页 `Spin`；方案/期两个请求并行，失败显示错误卡片 + 重试，不白屏。
- 写操作按钮请求期间 `loading`，禁止重复提交。
- `POST /periods` 失败不清空弹窗输入。

## 测试

- `modules/goals/console/*.test.tsx`：方案/期渲染、空态、新建期成功/409、历史月提示、
  报表未生成禁用态、缺 scope 的链接禁用态。
- `scripts/goal-period-report.test.mjs`：report_id 回写（含已发布跳过路径）。
- goals 迁移测试：003 幂等；`/periods` 返回 reportId。
- registry 生成物包含 goals 条目；模块 manifest/路由双向核对保持绿。
- 真机：目标菜单可见 → 新建期 → 填报链接可达 → 报表链接打开对应报表。

## 已知边界

- `goal_period` 新建目前没有审计列（现有 API 也没有写审计）。本期不做；
  若后续把「开期」视为需追溯的控制面动作，再补 `created_by`/审计表。
- 方案 CRUD 仍不在 UI；新目标类型 = 平台扩展。
- 页面不展示目标值/达成数字（那是报表职责），避免第二套口径。
