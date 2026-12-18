# 处理弹窗补报损原因 / 出库时间，修「关联订单」显示为空

> 日期：2026-12-18　状态：已批准（出库时间口径 2026-12-18 人裁；issue #3307）
> 上游：`2026-10-09-500-ticket-settlement-price-design.md`（挂原单取价面）；
> `2026-12-17-settlement-line-per-lot-design.md`（行粒度 = 批次行）。

## 1. 问题（生产实测，AS-00000056）

1. **「关联订单」恒为「—」**。#500 挂原单后，门店选的那张结算单号冻结在
   `aftersales.ticket.settlement_order_no`，而各处界面读的仍是旧列 `related_order`（#500 起不再写入）。
   2026-12-18 实测：现存 39 张工单 `related_order` 全为空串，单号都在 `settlement_order_no` 里。
   同因受影响六处：PC 列表「关联订单」列、详情弹窗、处理弹窗、Excel 导出「关联订单」列、
   按「关联订单号」搜索、移动端「关联单据」。
2. **处理弹窗不展示报损原因**。门店填的原因在 `ticket.remark`（AS-00000056 =「发霉」），
   `GET /tickets/:id` 已返回，只是弹窗没渲染（详情弹窗有）。
3. **处理弹窗缺出库时间**。

## 2. 出库时间口径（人裁）

**出库时间 = 结算单的审核时间**：调出单 `stg_lemeng_transfer_out.audit_time`、
批发出库单 `stg_lemeng_wholesale_out.audit_time`。

- 落选项：制单时间 `create_time`（AS-00000056 的 MO3120992612160053 为 16:26:13，比审核 16:48:26 早 22 分钟）、
  业务日期 `bizday`（只有日期）。
- 底数（2026-12-18 实测，12 月已审行）：MO 18,827 行、WO 5,073 行，`audit_time` 与 `create_time` 全有值；
  MO 无「审核早于制单」的行。两列在 staging 都是 `varchar`，形如 `2026-12-16 16:48:26`（乐檬本地时间，无时区）。

## 3. 设计

### 3.1 关联订单：读侧直接取冻结单号，不动存量数据

统一口径 `settlement_order_no`（#3307；**#3309 订正**：不再回退已停写的旧列 `related_order`——无极下线，
生产 39 张工单旧列全空，回退从未走到），输出键仍是 `related_order`：

| 位置 | 改法 |
|---|---|
| 管理端列表 `GET /tickets`、详情 `GET /tickets/:id`、导出 `GET /tickets/export` | SELECT 里 `related_order` 换成 `${RELATED_ORDER_SQL} as related_order`（= `settlement_order_no`） |
| 「关联订单号」搜索（`ticketWhere`） | 对 `RELATED_ORDER_SQL` `ilike` |
| 访客列表 `GET /guest/tickets`、详情 `GET /guest/tickets/:id` | 同上 |

- 前端六处展示零改动即恢复。单一事实源是 `settlement_order_no`；旧列 `related_order` 不再被读到。
- **不回填** `related_order` 列：不在生产写数据，也不制造两份同值。

### 3.2 报损原因：处理弹窗渲染 `remark`

处理弹窗基本信息表下方、附件上方加一块只读「报损原因」全文（最多 500 字，保留换行）；
空值显示「—」。样式沿用弹窗内既有的「次要文字标签 + 值」写法。

### 3.3 出库时间：取价面加列 + 管理端详情读侧关联

- 取价面 `data.dim_settlement_order_line` 加可空列 `order_out_time text`（迁移 062，幂等），
  `publish-dims.mjs` 两分支都带上：MO `max(t.audit_time)`、WO `max(w.audit_time)`。
- `GET /tickets/:id` 按工单冻结的自然键左联取价面，回 `settlement_out_time`（同值别名 `settlementOutTime`）；
  联不到行 ⇒ `null`。处理弹窗与详情弹窗在「到货时间」后展示，精确到分，空值「—」。
- **为什么读侧关联、不建单冻结**：
  - 冻结纪律（#500 spec §6.2）保的是**金额依据**（价、数量、批次、单位），出库时间不是金额依据；
  - 取价面是全史整批重发（2024-11-01 起，1,267,635 行），自然键是它的主键 ⇒ 关联稳定；
  - 读侧关联让存量 39 张工单**免回填**，也不引入「面列还没发布就建单」的部署先后序问题。
- 代价（接受）：源单被反审 / 删除后面里没了那一行，弹窗回落「—」。

### 3.4 duckle 原生优先（判停门记录）

本改动动了数据面工件 `publish-dims.mjs`，按 `.claude/skills/duckle-native-first` 过门：

- **查目录**（2026-12-18，数据面机 `lemeng-console-3120` 容器 `duckle components schema --json`，内建 417 项）：
  引擎**有** `src.postgres`（`sql` / `pushdown`）、`code.sql`、`snk.postgres`（`mode` / `conflictColumns` …）
  ⇒「warehouse → 平台 PG 的面发布」能力档位是 **② 有但本环境未验**，不是 ③。
- **本次不新增工件、不重选通道**：只在既有聚合 SQL 里透传一列源字段（无公式，不是口径原子）。
  通道沿用 #500 spec 的既定决定（「发布逻辑只在 publish-dims 一处」）。
- **登记缺口**：`duckle/README.md` §7.4 第 10 项。

## 4. 改动清单

| 文件 | 改动 |
|---|---|
| `modules/data/migrations/062_settlement_line_out_time.sql` | 新增：`add column if not exists order_out_time text` |
| `scripts/lemeng/publish-dims.mjs` | 两分支带 `audit_time`；insert 列与 `$16::text[]` |
| `deploy/data-plane.lock` | 重算 |
| `modules/aftersales/routes/ticket-query.ts` | `relatedOrderSql()` + 搜索 |
| `modules/aftersales/routes/ticket-manage.ts` | 列表 / 详情派生；详情左联取价面；`settlementOutTime` 别名 |
| `modules/aftersales/routes/ticket-export.ts`、`ticket-guest.ts` | 派生表达式 |
| `modules/aftersales/api-types.ts` | `settlement_out_time` |
| `modules/aftersales/console/tickets/ProcessDialog.tsx`、`DetailDialog.tsx` | 出库时间；处理弹窗加报损原因 |
| `docs/superpowers/specs/2026-10-09-500-ticket-settlement-price-design.md` | §4 面表、§6 读侧关联 |
| `duckle/README.md` | §7.4 第 10 项 |

## 5. 验收

- 路由（真库）：提单后管理端列表 / 详情 / 导出、访客列表 / 详情的 `related_order` = 结算单号；
  按 `relatedOrder=<单号>` 搜得到；旧列 `related_order` 有值但 `settlement_order_no` 空的行**不再**
  被读出或被搜到（#3309）；
  详情 `settlement_out_time` = 面里的值，面里没有该行 ⇒ `null`。
- 发布脚本：`union all` 两分支列序对齐用例覆盖新列。
- 真库预验：新聚合 SQL 在 pg_duckdb 上能跑（合并前在数据面容器里只读执行一次）。
- 界面：本地栈开处理弹窗与详情弹窗，看到报损原因、关联订单、出库时间。
- 部署后：`GET /tickets/56` 的 `settlement_out_time` = `2026-12-16 16:48:26`（需 `data.publish_dims` 发布一轮）。

## 6. 不做

- 导出与列表加出库时间；移动端提报页展示出库时间。
- 把 `related_order` 回填成结算单号。
- 把取价面发布整体迁到 duckle 管线（见 §3.4 登记）。
