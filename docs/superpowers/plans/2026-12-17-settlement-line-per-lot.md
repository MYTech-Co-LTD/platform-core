# 结算行按批次拆行 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 取价面 `data.dim_settlement_order_line` 的 MO 行按批次拆成一行一批；移动端选单一行一选（单号 × 批次），对齐无极。

**Architecture:** 只改发布 SQL 的 MO 分支（group by 加批次、`lot_no` 单值、`line_key` 多批追加批次哈希）；消费侧
`GET /guest/settlement-orders` 增 `lotNo` 并按 `lot_no` 排序；移动端提单页把「订单 → 行」两级下拉改为
（单据 × 批次）扁平选项。无 schema 迁移，旧工单快照不回填。

**Tech Stack:** pg / SQL（warehouse PostgreSQL 18）、Hono 路由、Vue 3 + TDesign、vitest。

**设计依据：** `docs/superpowers/specs/2026-12-17-settlement-line-per-lot-design.md`；issue #3281。

## Global Constraints

- `line_key` 必须满足 `SubmitBody` 正则 `^[0-9A-Za-z_-]{1,32}$` 且 `(org, order_no, item_code, line_key)` 唯一。
- MO / WO `union all` 列序逐位一致（`publish-dims.test.ts` 守卫）。
- 不改 schema；不迁旧工单。
- 路由文件与 manifest 声明同步（无新路由）；Conventional Commits，scope `aftersales` / `data`（PR 一个 scope）。

---

### Task 1: 发布面按批次拆行

**Files:** Modify `scripts/lemeng/publish-dims.mjs`（`buildFaceSql` MO 分支）；Test `scripts/lemeng/publish-dims.test.ts`

- [ ] MO 分支：`coalesce(max(nullif(t.lot_number, '')), '') as lot_no`；`line_key` = 单批 `grade`、
      多批 `grade || '-' || substr(md5(批次), 1, 12)`；`group by` 加 `coalesce(nullif(t.lot_number, ''), '')`。
- [ ] 测试：`lot_no` 不聚合、`line_key` 含 md5/count over、group by 含批次。

### Task 2: 选单接口

**Files:** Modify `modules/aftersales/routes/ticket-guest.ts`、`modules/aftersales/api-types.ts`；
Test `modules/aftersales/routes/ticket.test.ts`

- [ ] `settlement-orders` select + 响应增 `lotNo`；`order by … item_code, lot_no, line_key`。
- [ ] 测试：同单两批返回两行（各带 lotNo）；选第二批次建单冻结该批数量/单价/批次号。

### Task 3: 移动端一行一选

**Files:** Modify `modules/aftersales/mobile/src/shims/wuji-data.ts`（`SettlementLineRow.lotNo`）、
`modules/aftersales/mobile/src/pages/afterSalesWorkOrderSubmit.vue`；
Test `modules/aftersales/mobile/src/pages/afterSalesWorkOrderSubmit.test.ts`、`useAfterSalesData.test.ts`

- [ ] `settlementOptions` 扁平化（value = `${orderNo}|${lineKey}`）、选项显示单号/商品/批次/数量；
      去掉第二级「行」下拉；商品卡加「批次号」；换店/换商品清空选中值。
- [ ] 测试：选项值改 `orderNo|lineKey`；新增多批用例（选第二批次后上界=该批数量、卡片显示该批批次号）。

### Task 4: 全量验证与上线

- [ ] `pnpm --filter aftersales typecheck`、mobile typecheck/build、根 `pnpm typecheck` + 静态门禁。
- [ ] ASCII 工作树全量 `pnpm test`。
- [ ] 自己开浏览器/dev-stack 走一遍移动端多批选择（可选）。
- [ ] PR（`Closes #3281`）→ CI CLEAN → 合并 → 部署后手动触发 `data.publish_dims` → 查
      `MO3120992612090105` 两行各 21 公斤/35 元、`line_key` 形如 `0-<12hex>`、`lot_no` 各自单值。
