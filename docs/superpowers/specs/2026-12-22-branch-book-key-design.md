# 门店维跨账套唯一键（branch book key）设计

> 日期：2026-12-22
> 关联 issue：#3321
> 取代口径：`2026-10-07-cross-module-data-consumption.md` 中「按 `(org, code)` 跨账套去重」的发布口径（该口径假定两账套同 code 是同一家门店，实测不成立）。

## 1. 问题与事实

2026-12-22 生产核对（`staging.stg_lemeng_branch` 最新快照）：

- 3120（熊喵）：277 家门店；64188（品品甜）：130 家门店。
- 两账套**门店互不重合**，但各自生成的门店编码会撞名：共 31 个 code 同时出现在两个账套（含 `99` 管理中心，以及 `永仁01`、`楚雄01`、`下关01` 等 30 个真实门店编码）。
- `data.dim_branch` 当时 376 行（3120 276 + 64188 100）：`publish-dims.mjs` 的 `distinct on (org, code)` 按 `system_book asc` 只保留 3120 行，把 64188 的 31 个撞名门店全部折叠丢弃。湖里 `dim_branch` 与零售事实（按 `system_book + branch_num`）均有数据，丢失只发生在平台发布层。

结论：门店的租户内唯一标识必须是 **账套内编码**，不能用跨账套裸 `code`。

## 2. 决策

### 2.1 发布键

- `data.dim_branch.code` 存**租户内唯一门店键**：`source_book || ':' || 源门店编码`，例如 `3120:永仁01`、`64188:永仁01`。
  - 分隔符 `:` 不在乐檬源编码字符集内；所有既有消费方继续把 `code` / `store_code` 当作门店键，无需引入第二套 key 字段或改 API 参数名。
  - 前缀带账套，未来任一账套新增同 code 门店时键保持稳定，不会再发生因撞名导致的键漂移。
- 新增 `data.dim_branch.branch_code`：源侧门店编码（原 `code`，如 `永仁01`），用于展示、搜索、源侧匹配和排障。
- `source_book` / `snapshot` 语义不变；`dim_item` 不在本变更范围（商品编码未出现此问题）。
- 外部客户（`data.client_store_override.store_name <> ''`）的 `X…` 编码不是门店维编码，保持不变。

### 2.2 发布脚本 `scripts/lemeng/publish-dims.mjs`

- `dim_branch` 不再跨账套 `distinct on (org, code)`：按 `(org, system_book, code)` 取数，写入 `code = system_book || ':' || code`、`branch_code = code`。两账套全部门店进入发布表。
- 取价面 `dim_settlement_order_line`：
  - MO 分支经 `stg_lemeng_branch`（`system_book + branch_num`）取 `b.system_book || ':' || b.code`。
  - WO 分支：`client_store_override` 优先；名称精确匹配 `stg_lemeng_branch.name` 后同样返回 `b.system_book || ':' || b.code`（同名只可能来自一本书时不受影响；两书同名时按既有 `system_book asc` 确定，且键带书不会错配）。
  - 对照表值白名单允许 `:`（普通对照的目标键可能是 canonical key）。
- 日志计数口径改为「两账套合并后的全部门店」。

### 2.3 迁移

新迁移 `modules/data/migrations/064_branch_book_key.sql`（幂等，全量重跑安全）：

1. `dim_branch` 加 `branch_code text not null default ''`；旧行（`branch_code = ''` 且 code 不含 `:`）回填 `branch_code = code`，再改写 `code = source_book || ':' || branch_code`。
2. `data.store_profile`、`data.store_profile_audit`、普通对照行（`client_store_override.store_name = ''`）的旧裸 `store_code` 按当前 `dim_branch` 唯一旧行映射到 canonical `code`；外部客户行不动。
3. 重建 `data.v_store_profile`（列形状不变）与 `data.v_aftersales_store`（末尾追加 `branch_code text`，外部客户为 null）。

新迁移 `modules/aftersales/migrations/017_branch_book_key.sql`（幂等）：

- `aftersales.employee.store_code`、`aftersales.employee_store.store_code`、`aftersales.ticket.store_code` 的旧裸编码按旧 `dim_branch` 唯一行映射到 canonical key。兼容 data 模块迁移先/后执行（`dim_branch` 有/无 `branch_code` 两种形状均处理；空表 no-op）。
- 碰撞 code 的旧引用归旧发布行所属账套（3120 优先），与迁移前页面所见一致；工单快照 `store_name` 保留原值。历史 `employee_approval` JSON 是审批快照，迁移时无 pending 行，不做改写。
- 现有唯一索引 `employee_store(org, employee_id, store_code)` 在 canonical 化后仍成立（旧 code 集合到 canonical 是单射）。

### 2.4 消费方与接口

- `data.v_aftersales_store` 额外暴露 `branch_code`；售后路由读视图列按名字，`StoreItem` 接口形状不变。
- 校验：`ticket-guest` 的 `SubmitBody.storeCode`、`registration-guest` 的 `guard/stores codes` 白名单允许 `:`（长度上限 64 不变，canonical 实测最长 18）。
- 搜索：`GET /guest/stores` 的 `exact` 名称/编码检索同时匹配 `branch_code`（用户输入源编码 `永仁01` 可命中两账套各自门店）；`codes=` 按 canonical key 精确匹配。
- `store_profile` 写面继续用 `code`（canonical）作 `storeCode`；CSV 导入导出的可见编码均为 canonical key。
- 运维脚本：
  - `scripts/aftersales-external-store.mjs` 外部编码撞门店检查同时比对 `code` 与 `branch_code`。
  - `scripts/gen-store-map.mjs` + `modules/aftersales/migration/store-map.ts` 用源裸编码匹配 `branch_code`，输出 canonical `code`；同名/撞码用名称消歧。
  - `scripts/seed-brand-assignment.mjs` `--from-wuji` 的裸 `store_code` 通过 `branch_code` + 名称解析到 canonical key；无法唯一解析计 skipped。
- 门禁/合同：`scripts/data-dependencies.lock.json` 登记 `data.dim_branch.branch_code` 与 `data.v_aftersales_store.branch_code`。

## 3. 方案对比（为什么不选其他）

| 方案 | 说明 | 结论 |
|---|---|---|
| 维持跨账套按 code 去重 | 现状，64188 撞名门店永久丢失 | 不可接受 |
| 新增独立 `store_key` 列，API/前端全部改传 storeKey | 语义最显式，但要改所有 API 字段、移动端/控制台、持久化列名、大量测试与文档 | 改动面翻倍；现有 `code` 本来就是「门店唯一键」位置，直接复用列更小 |
| 仅给撞名 code 加前缀 | 只改 31 家，但未来新增同 code 门店时键会变化，引用会漂移 | 不稳定 |
| **所有门店 key = `账套:源编码`** | 键稳定、跨账套唯一；`branch_code` 保留源编码；旧引用按旧发布行一次性映射 | **采用** |

## 4. 验收

1. `data.dim_branch` 发布后包含两账套最新快照全部门店（277 + 130，以 staging 实际为准），每个 `code` 唯一且等于 `source_book:branch_code`。
2. `data.v_aftersales_store` 同时列出 `3120:永仁01`（熊喵楚雄永仁1店）与 `64188:永仁01`（品品甜楚雄永仁1店）；售后员工门店链、工单、门店画像均按 canonical key 命中。
3. `data.v_store_profile`、`data.dim_settlement_order_line`、`data.client_store_override`（外部客户）行为不回归；历史 `store_profile` 品牌/等级不丢失。
4. 迁移 SQL 裸跑两遍幂等；单测、typecheck、脚本门禁、dataDependencies lock 对账通过。
5. 部署后回读生产：`dim_branch` 407 行、`v_aftersales_store` 含全部撞名门店、无孤儿 `store_code` 的工单/员工引用。
