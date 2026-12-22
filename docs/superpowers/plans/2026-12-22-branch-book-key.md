# 门店维跨账套唯一键 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task (single session, inline).

**Goal:** 修复 `data.dim_branch` 跨账套按裸 code 去重丢失 64188 门店的问题，发布侧与消费侧统一使用 `账套:源编码` 唯一键。

**Architecture:** `data.dim_branch.code` 改为 `source_book || ':' || branch_code`（`branch_code` 新增列保留源编码）；发布脚本全量发布两账套；迁移一次性把既有 `store_profile`、员工门店链、工单、普通对照的裸编码按旧派发行映射到 canonical key；售后视图/校验/搜索/运维脚本适配。设计正典：`docs/superpowers/specs/2026-12-22-branch-book-key-design.md`。

**Tech Stack:** Node ESM (`scripts/lemeng/publish-dims.mjs`), PostgreSQL migrations, Hono + zod routes, Vitest + pg.

## Global Constraints

- 迁移 SQL 必须可裸跑两遍不报错、结果一致（`rawMigrationSqls` 测试）。
- `data.dim_branch` 行集变更必须同步 `scripts/data-dependencies.lock.json`（`check-data-dependencies.mjs` 对账）。
- 不改 `dim_item`；外部客户 `X…` 编码不变。
- 提交：`fix(data): ...`，PR body 含 `Closes #3321`；不手写 CHANGELOG；保留 provenance trailer。
- 不打印/写入任何密钥；生产操作只走 openship MCP。

---

### Task 1: 发布脚本发布两账套全量门店 + canonical key

**Files:**
- Modify: `scripts/lemeng/publish-dims.mjs`
- Modify: `scripts/lemeng/publish-dims.test.ts`

**Steps:**
- [ ] 在 `publish-dims.test.ts` 增加回归用例：`buildBranchPublishSql()` 按 `(org, system_book, code)` 取数（非 `distinct on (org, code)`），产出 `system_book || ':' || code as code` 与 `code as branch_code`；`buildFaceSql` 的 MO/WO 均产出 `system_book || ':' || code`；override 白名单接受 `3120:永仁01` 并仍拒绝引号/分号/空格。
- [ ] 运行 `pnpm exec vitest run scripts/lemeng/publish-dims.test.ts`（预期 RED）。
- [ ] 实现：
  - 导出 `buildBranchPublishSql()`：`select distinct on (org, system_book, code) org, system_book || ':' || code as code, code as branch_code, name, enable, address, phone, region_id, province, city, district, system_book from staging.stg_lemeng_branch where snapshot = $1::date order by org, system_book, code, enable desc nulls last`。
  - `main()` 改用该 SQL；insert 列增加 `branch_code`；日志去掉「跨账套去重」。
  - `buildFaceSql` MO 的 store_code = `max(b.system_book || ':' || b.code)`；WO 名称匹配子查询两处返回 `b.system_book || ':' || b.code`。
  - `OVERRIDE_VALUE_RE` 允许 `:`；更新头注解释 new 口径。
- [ ] 重跑测试 GREEN。

### Task 2: data 迁移 064 + 视图重建 + 依赖 lock

**Files:**
- Create: `modules/data/migrations/064_branch_book_key.sql`
- Modify: `modules/data/module.test.ts`（新增 064 迁移测试 + 更新 009 注释/列断言）
- Modify: `modules/data/domain/aftersales-store-view.test.ts`（v_aftersales_store 列集增加 branch_code）
- Modify: `scripts/data-dependencies.lock.json`（用 `--write-lock` 或手工同形更新）
- Modify: `modules/data/domain/store-profile.test.ts` 或新增 case（同 branch_code 两门店 profile 互不影响，视图两行都在）

**Steps:**
- [ ] 增加测试：在同一 org 插入 `3120:永仁01` / `64188:永仁01`（branch_code 均 `永仁01`），`v_aftersales_store` 返回两行且 branch_code 正确；`v_store_profile` 两行可分别写 profile；064 在事务内模拟旧裸行 + 旧 store_profile + 旧普通对照映射到 canonical（含重复执行幂等）。
- [ ] 写 `064_branch_book_key.sql`：add column `branch_code`；旧行回填/改写；映射 `store_profile`/`store_profile_audit`/普通 `client_store_override`；`drop view if exists` 重建 `v_store_profile` 与 `v_aftersales_store`（后者末尾 `branch_code`）。
- [ ] 更新 `scripts/data-dependencies.lock.json`（`data.dim_branch` 加 branch_code；`data.v_aftersales_store` 加 branch_code）。
- [ ] 通过测试（本地有 DB 时跑 pg 用例；无 DB 时至少纯迁移 SQL 检查并说明）。

### Task 3: aftersales 迁移 017 与接口兼容

**Files:**
- Create: `modules/aftersales/migrations/017_branch_book_key.sql`
- Modify: `modules/aftersales/routes/ticket-guest.ts`（storeCode regex 允许 `:`）
- Modify: `modules/aftersales/routes/registration-guest.ts`（codes regex 允许 `:`；exact 搜索匹配 `branch_code`）
- Modify: `modules/aftersales/routes/registration-guest.test.ts`（canonical 撞码门店搜索/提交用例）
- Modify: `modules/aftersales/module.test.ts`（017 幂等/映射测试，若可加）

**Steps:**
- [ ] 测试先行：canonical key `64188:永仁01` 能通过提交/查询校验；`exact=1&q=永仁01` 命中两账套行（或按现有夹具验证 branch_code 匹配）。
- [ ] 写 `017_branch_book_key.sql`：PL/pgSQL 判断 `data.dim_branch` 是否存在及有无 `branch_code`，把 `aftersales.employee` / `employee_store` / `ticket` 中不含 `:` 且能匹配旧 dim 行的 store_code 更新为 canonical；不匹配/空值/已 canonical 不动。
- [ ] 更新两处校验 regex 与注释；`GET /guest/stores` exact 分支加 `or branch_code = any(...)`。
- [ ] 运行相关测试。

### Task 4: 运维脚本与工具适配

**Files:**
- Modify: `scripts/aftersales-external-store.mjs`（撞码检查同时看 `branch_code`）
- Modify: `modules/aftersales/migration/store-map.ts` + `store-map.test.ts`（按 `branchCode` 匹配，输出 canonical code；撞码用名称消歧）
- Modify: `scripts/gen-store-map.mjs`（select `branch_code` 并传入）
- Modify: `scripts/seed-brand-assignment.mjs`（`--from-wuji` 通过 dim_branch 的 branch_code/name 解析 canonical code，无法解析计 skipped）

**Steps:**
- [ ] store-map 测试：canonical dims 撞码源行按名称唯一匹配；旧形状测试保持绿。
- [ ] 实现并运行 `pnpm exec vitest run modules/aftersales/migration/store-map.test.ts scripts/aftersales-external-store.test.ts`。

### Task 5: 全量验证、文档与 PR

**Files:**
- Maybe update `docs/architecture.md`（若需指针）、旧 spec 无需改；新 spec 已落盘。
- Check `pnpm run typecheck`, `pnpm exec vitest run` 相关，`node scripts/check-manifests.mjs`, `scripts/check-data-dependencies.mjs`（若本地有 DB）。

**Steps:**
- [ ] 跑测试/类型/门禁，记录结果。
- [ ] commit（Conventional Commits，每个 task 或合并提交），push，`gh pr create --base main` body `Closes #3321`。
- [ ] 等 CI CLEAN 后请示用户合并。
- [ ] 合并部署后经 openship MCP 触发 publish-dims job，回读生产 `dim_branch` 407 行、撞名门店两家都在、孤儿 store_code 为 0；验证门店页。
