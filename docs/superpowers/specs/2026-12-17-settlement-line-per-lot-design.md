# 结算行按批次拆分（选单按批次挑）设计

> 日期：2026-12-17　状态：已批准（用户同日选「一行一选：单号+批次合并成一条」「旧工单保持快照不动」）
> 上游正典：`2026-10-09-500-ticket-settlement-price-design.md`（取价面设计；本次改其 §4 的行粒度）。

## 1. 问题

一个配送单（MO 调拨出库）的同一商品会跨批次发货。现发布面 `data.dim_settlement_order_line`
按 `(org, order_no, item_code, grade)` 聚合，`lot_no` 用 `string_agg(distinct …, '、')` 拼在一起。
例：MO `MO3120992612090105` 商品 FT140059 分两批各 21 公斤 ⇒ 选单页只有一行「42 公斤」，
批次显示「20261209150白二带、20261208144白二带」；工单冻结 `settlement_lot_no` 是拼串、
`basic_quantity` 是两批之和（42）。报损时无法确定哪一批，也无法按批定责。

无极那边每个批次是一条数据，门店选单时同一单据号会出现多条（每条对应一个批次）供选择。

**生产实测（2026-12-17）**：`data.dim_settlement_order_line` 1,254,067 行，其中 `lot_no` 含「、」的
9,144 行（transfer 9,094 / wholesale 50）；近 30 天按批次拆行后约 33,122 → 33,332 行（+210）。
全部 transfer 行的 `line_key` 都是 `'0'`（grade 恒 0）。

## 2. 裁决（2026-12-17 用户确认）

1. **发布面按批次拆行**：MO 分支按 `(org, order_no, item_code, grade, 批次)` 聚合，一行=一个批次。
2. **移动端一行一选**：订单下拉每个（单×批次）一条，同单号重复出现；选项显示单号、商品、批次、
   数量；选中即同时选中订单与批次。去掉原第二级「行」下拉。
3. **旧工单保持快照不动**：已冻结的批次/数量/单价不回填；后续仅新提交的工单按批次行。

## 3. 设计与改动点

### 3.1 发布面（`scripts/lemeng/publish-dims.mjs` `buildFaceSql` MO 分支）

- 分组加批次：`group by t.org, t.order_no, t.item_code, coalesce(t.item_grade_num, 0), coalesce(nullif(t.lot_number, ''), '')`。
- `lot_no`：`coalesce(max(nullif(t.lot_number, '')), '')`——单值；源无批次 ⇒ 空串。
- `quantity` / `money` / `price_minor`：沿用现有公式，但按组内（该批次）求和。
- `line_key`：PK `(org, order_no, item_code, line_key)` 需要在一单多批时仍唯一，且满足
  `SubmitBody.lineKey` 的 `^[0-9A-Za-z_-]{1,32}$`：
  - 同 `(org, order_no, item_code, grade)` **只有一个批次分组**（含无批次）⇒ 保持原值 `grade::text`（绝大多数行，今日全是 `'0'`）；
  - 有多个批次分组 ⇒ `grade || '-' || substr(md5(批次), 1, 12)`。用批次自身哈希（稳定：同批次键不随集合变化）。
- WO（wholesale）分支**不动**：本来就是每明细行一条（`line_key = order_detail_num`）；其 `lot_no`
  里出现的「、」来自源 `lot_number` 本身，不做拆。
- 无表/列 schema 变更，无需迁移；发布仍是整表 delete + 批量 insert。
- 防重：`assertFaceKeysUnique` 原样保留（哈希 12 位碰撞即硬失败，不静默）。

### 3.2 选单接口（`routes/ticket-guest.ts`）

- `GET /guest/settlement-orders`：每行增 `lotNo: string`（空串=无批次）；排序加 `lot_no`
  （`order_bizday desc, order_no, item_code, lot_no, line_key`）。

### 3.3 移动端（`mobile/src/pages/afterSalesWorkOrderSubmit.vue`）

- 选单下拉改为扁平选项：`value = ${orderNo}|${lineKey}`；显示「单号 · 商品 · 批次 · 数量单位」；
  选中后同步 `selectedOrder` / `selectedLine`（并预填到货日期）。移除第二级「行」下拉。
- 商品信息卡加「批次号」行。
- 改商品/换门店重拉订单时清空选中的结算行值。

### 3.4 提交（`POST /guest/tickets`）

不改：仍按 `(org, order_no, item_code, line_key)` 取行；冻结 `settlement_lot_no` = 该批次单值，
`basic_quantity` = 该批次数量，`price_minor` = 该批次单价。旧 line_key 缓存失效 ⇒ 既有
`PRICE_NOT_FOUND`（提示重选订单）兜底。

## 4. 测试与验收

- `publish-dims.test.ts`：MO 分支按批次分组；`lot_no` 不聚合；`line_key` 含 md5 与 grade；列序仍对齐。
- 路由（真 PG）：`settlement-orders` 返回 `lotNo`；同单同商品两批返回两行；用第二批次 `lineKey`
  提交 ⇒ 冻结该批次数量/单价/批次号。
- 移动端：扁平选项（同单号多条）、选项带批次/数量、选中后商品卡显示批次号；既有用例改选值格式。
- 部署后：手动触发 `data.publish_dims`（或等夜间 11:43 发布）→ 查
  `MO3120992612090105` 拆成两行（各 21 公斤、35 元/公斤、各自批次、line_key `0-<hash>`）→
  移动端选单看到 2 条同单号选项。

## 5. 边界 / 明确不做

- 不回填旧工单；不拆 WO 源带「、」的批次文本。
- 旧的合并批次行在下次发布后自然消失（整表替换）。
- 无 schema 迁移。
