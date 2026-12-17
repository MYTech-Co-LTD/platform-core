# 员工档案：后台编辑/删除 + 移动端「我的信息」入口 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让管理员能在后台人员页直接改员工的姓名/手机/门店、删除员工；让已登记员工在移动端有入口走到「编辑信息」。

**Architecture:** 只在售后模块内加两条管理端路由（`PUT/DELETE /employees/:id`），门店链统一写
`employee_store`（移动端「我的登记」的唯一数据源）；权限走 manifest 声明（编辑 = `aftersales:manage`，
删除 = 复用 `aftersales:delete`）。前端两处：console 人员页（编辑/删除/筛选/分页/门店列）与
mobile（「我的工单」页入口 + 登记页变更审批态）。

**Tech Stack:** Hono + pg（路由，同事务 + 审计）；React + antd（console）；Vue 3 + TDesign（mobile）；vitest（真 PG / testing-library）。

**设计依据：** `docs/superpowers/specs/2026-12-17-aftersales-employee-admin-edit-and-mobile-entry-design.md`
（用户 2026-12-17 批准：删除复用工单删除权限；三处顺带改动一并做）。

## Global Constraints

- 审计 detail **不记手机号明文**（沿用 `employee.create` 的纪律）。
- 路由注册与 manifest 声明**同一提交**；未声明 = 部署后恒 403；声明集合 ≠ 注册集合 = 装载失败。
- 所有 SQL 带租户谓词 `org = $N`（`check-org-scope.mjs`）；跨租户 id 一律 404。
- `storeCodes` 至少一家；门店必须在本租户 `data.dim_branch`。
- console：列表搜索框与主操作同排；分页 >50 行才开；危险操作 `danger` + 二次确认，文案写清后果；
  保存后**先刷新再提示**；入口显隐 = `session.scopes`。
- mobile：不改门店选择器（整名/编号精确匹配）、不改提交接口、不改服务端差异计算。
- 提交用 Conventional Commits，scope 一个（`aftersales`）；feat 必须先有 issue；CHANGELOG 不手写。

---

### Task 1: 后端路由——编辑、删除、列表补门店链、新建落门店链

**Files:**
- Modify: `modules/aftersales/routes/masterdata.ts`（员工段）
- Modify: `modules/aftersales/api-types.ts`（`EmployeeItem.storeCodes`、新增 `EmployeeUpdateBody`）
- Modify: `modules/aftersales/manifest.yaml`（两条声明 + `aftersales:delete` 显示名）
- Test: `modules/aftersales/routes/masterdata.test.ts`、`modules/aftersales/routes/audit.test.ts`

**Interfaces:**
- Produces: `PUT /employees/:id` `{ name, phone?, storeCodes } → { id }`；
  `DELETE /employees/:id → { ok, id }`；`GET /employees` 行增 `storeCodes: string[]`；
  `POST /employees` 增收 `storeCodes?: string[]`。
- 内部复用：`toStoreCodes(raw)`（去重保序）、`assertStoresInOrg(client, org, codes)`、
  `replaceEmployeeStores(client, org, employeeId, codes)`、`readEmployeeStores(client, org, id)`。

- [ ] **Step 1: 写失败测试**（masterdata.test.ts，ORG 已有门店 101/102）

```ts
const put = (path: string, body: unknown) => ({ method: 'PUT' as const, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const seed = async (over: Record<string, unknown> = {}) => {
  const r = await pool.query<{ id: string }>(
    `insert into aftersales.employee(org, name, phone, open_id, approve_status, store_code)
     values ($1, '旧名', '13800000000', 'o-edit-1', 'approved', '101') returning id`, [ORG])
  return Number(r.rows[0]!.id)
}

it('PUT /employees/:id：改姓名/门店 ⇒ 同步重建 employee_store、store_code=第一家，并写 employee.update', …)
it('PUT 省略 phone ⇒ 不改手机号；审计不含手机号明文', …)
it('PUT 门店不在本租户 / 空数组 ⇒ 400 STORE_NOT_FOUND / INVALID_BODY，且库里没动', …)
it('DELETE /employees/:id：清 employee_store + employee，写 employee.delete；工单不受影响', …)
it('无 aftersales:delete ⇒ DELETE 403（门卫）', …)   // 用 makeIdentity({ scopes: ['aftersales:manage'] }) 的 app
it('POST /employees 带 storeCodes ⇒ 同步落 employee_store', …)
it('GET /employees 每行带 storeCodes（employee_store 全集）', …)
```

- [ ] **Step 2: 跑测试确认失败**：`cd modules/aftersales && DATABASE_URL=… pnpm exec vitest run routes/masterdata.test.ts`
- [ ] **Step 3: 实现**（masterdata.ts）
- [ ] **Step 4: 跑测试确认通过；`pnpm exec tsx scripts/check-manifests.mjs`；`pnpm --filter aftersales typecheck`**
- [ ] **Step 5: Commit** `feat(aftersales): 员工档案支持后台直接编辑与删除`

### Task 2: 正典回写

**Files:**
- Modify: `docs/superpowers/specs/2026-09-15-aftersales-module-design.md`（§2.2 权限表、§2.5 新小节、§7 修订记录）
- Modify: `docs/superpowers/specs/2026-12-17-aftersales-employee-admin-edit-and-mobile-entry-design.md`（状态改「已批准，实施中」）

- [ ] **Step 1: 写文档**；`pnpm exec tsx scripts/check-doc-citations.mjs origin/main`
- [ ] **Step 2: Commit** `docs(aftersales): 员工档案后台编辑/删除的设计与正典回写`

### Task 3: console 人员页

**Files:**
- Modify: `modules/aftersales/console/employees/index.tsx`
- Create: `modules/aftersales/console/employees/StorePicker.tsx`（多选；一次性拉全 `GET /stores`，前端过滤）
- Test: `modules/aftersales/console/employees/index.test.tsx`

**Interfaces:**
- `StorePicker` props: `{ value?: string[]; onChange?: (codes: string[]) => void; stores: StoreLite[] }`
- `useAllStores(): { stores: StoreLite[]; failed: boolean }`（`StoreLite = { code: string; name: string }`）
- 页面内：`canDelete = (outlet?.session?.scopes ?? []).includes('aftersales:delete')`

- [ ] **Step 1: 写失败测试**
  - 持 `aftersales:delete` ⇒ 每行有「删除」；不持 ⇒ 没有
  - 点「编辑」⇒ 弹窗回填姓名/手机/门店；保存 ⇒ `PUT /employees/1` 体 `{ name, phone, storeCodes }`
  - 关键词筛选：输入「张」只剩张三；无匹配文案与空态文案不同
  - 行数 ≤ 50 ⇒ 无分页控件（保留既有用例）
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**（行操作：通过/驳回 + 编辑 + 删除；门店列显示全部门店；筛选 + >50 行分页；
  保存/删除后先 `reload()` 再 `message.success`）
- [ ] **Step 4: 跑测试确认通过；`pnpm --filter @platform/web typecheck`**
- [ ] **Step 5: Commit** `feat(aftersales): 人员页支持编辑、删除、筛选与分页`

### Task 4: mobile 入口与变更审批态

**Files:**
- Modify: `modules/aftersales/mobile/src/pages/myTickets.vue`（门店行右侧「我的信息」）
- Modify: `modules/aftersales/mobile/src/pages/storeEmployeeApproval.vue`（变更审批中提示、隐藏编辑、返回）
- Test: `modules/aftersales/mobile/src/pages/storeEmployeeApproval.test.ts`、新建 `myTickets.test.ts`

- [ ] **Step 1: 写失败测试**
  - 我的工单（已登记）⇒ 渲染「我的信息」，点击 ⇒ `router.push({ name: 'register' })`
  - 登记页：已登记 + `hasPendingApproval` ⇒ 有「信息修改审批中」、无「编辑信息」
  - 登记页：已登记 ⇒ 有「返回我的工单」
- [ ] **Step 2: 跑测试确认失败**
- [ ] **Step 3: 实现**
- [ ] **Step 4: 跑测试确认通过；`pnpm --filter @aftersales/mobile typecheck` + `build`**
- [ ] **Step 5: Commit** `feat(aftersales): 移动端给已登记员工加「我的信息」入口`

### Task 5: 全量验证与交付

- [ ] `pnpm typecheck`；ASCII 路径工作树里 `pnpm test`（中文工作树路径会让 server/notify 误红）
- [ ] `check-manifests`、`lint-architecture`、`check-org-scope`、`check-tenant-isolation`、`check-env-example`
- [ ] 自己开浏览器走人员页：筛选 → 编辑（门店多选）→ 保存 → 列表刷新 → 删除（无码不可见 / 有码二次确认）
- [ ] 开 issue → PR（`Closes #N`）→ CI CLEAN → 合并 → 容器内 grep 判据
- [ ] 生产用测试账号走「后台改门店 → 移动端立即生效」
