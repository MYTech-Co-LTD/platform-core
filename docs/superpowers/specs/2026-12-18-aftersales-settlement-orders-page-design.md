# 管理端「订单」页：采集到的结算单列表与详情（售后管理 → 订单）

> 日期：2026-12-18　状态：已批准（人裁：售后结算单含批次、放售后管理菜单下、订单级列表 + 抽屉明细；issue #3317）
> 上游：`2026-10-09-500-ticket-settlement-price-design.md`（取价面 `data.dim_settlement_order_line`）、
> `2026-12-17-settlement-line-per-lot-design.md`（批次行）、`2026-12-18-aftersales-external-customer-store-design.md`
> （外部客户门店 `data.v_aftersales_store`）。

## 1. 需求

管理员能在控制台以列表形式浏览采集到的**售后结算单**（调出单 MO + 批发出库单 WO，含批次），
搜索并查看某张单的详细信息。现在这些数据只在移动端选单页（按员工有资格的门店）可见，
PC 管理端没有入口——排查「某单为什么关联不到」只能进数据库查。

数据源 = 取价面 `data.dim_settlement_order_line`（售后 manifest 已声明只读依赖，1,277,363 行，
2024-11-01 起；近 30 天 37,106 行 / 7,489 单；全史 240,168 单）。不需要新采集、发布或迁移。

## 2. 范围

- **入口**：售后管理左侧菜单新增「订单」页签（`/console/aftersales/orders`，`aftersales:manage`，
  与工单/门店/人员同一档）；权限码复用，不新增。
- **列表（订单级，一行一张结算单）** + **点击单号打开抽屉看明细行**。不做每行一个批次行。
- 不新增数据库迁移、不改发布脚本、不改移动端、不改工单页（后续可选：工单详情「关联订单」跳到本页详情）。

## 3. 服务端接口（模块 `aftersales`，scope `aftersales:manage`）

新增路由文件 `routes/settlement-orders.ts`，manifest `api.internal` 声明两条：

### 3.1 `GET /settlement-orders`

查询参数：

| 参数 | 说明 | 校验 |
|---|---|---|
| `q` | 关键字。形如 `MO`/`WO` + 数字（大小写不敏感）⇒ **单号前缀**（`order_no LIKE upper(q) \|\| '%'`，只含字母数字、无通配符）；否则 ⇒ 商品：`item_code` 前缀或 `item_name` 模糊（`ILIKE`，`%`/`_` 按字面量转义） | — |
| `source` | `''` / `transfer`（调出单）/ `wholesale`（批发单） | 非法 ⇒ 400 `INVALID_SOURCE` |
| `storeCode` | 门店编码精确匹配（含外部客户 `X…`） | — |
| `from` / `to` | 业务日期闭区间 `YYYY-MM-DD`；可只给一端 | 非法日期 ⇒ 400 `INVALID_DATE` |
| `page` / `size` | 与 `/tickets` 同一分页口径（默认 20 / 上限 100，非法值回落默认） | — |

聚合查询（按单）：

```sql
select l.order_no,
       max(l.source) as source,
       max(l.store_code) as store_code,
       coalesce(max(nullif(s.name, '')), max(nullif(l.store_name, '')), max(l.store_code)) as store_name,
       min(l.order_bizday)::text as bizday,
       max(l.order_time) as create_time,
       max(l.order_out_time) as out_time,
       count(*)::int as line_count,
       sum(l.quantity) as quantity,
       round(sum(l.money) * 100)::bigint as amount_minor
  from data.dim_settlement_order_line l
  left join data.v_aftersales_store s on s.org = l.org and s.code = l.store_code
 where l.org = $1 [filters]
 group by l.order_no
 order by min(l.order_bizday) desc, l.order_no desc
 limit $size offset $offset
```

- `store_name` 优先取 `data.v_aftersales_store.name`（外部客户有登记名），其次面里的 `store_name`，
  最后回落 `store_code`。
- `total` = `count(*)` over `(select 1 ... where [filters] group by order_no)`；分页参数按 `Paged<SettlementOrderSummary>` 返回。
- **性能**（2026-12-18 生产 `EXPLAIN` 实测）：
  - 单号前缀：主键 `(org, order_no, item_code, line_key)` **Index Only Scan**（Index Cond = org，前缀条件在
    Filter）——生产实测全史约 0.4s、≤30 天窗口毫秒级。⚠️ 试过写成 `order_no < q || '~'` 的范围条件
    （本想走 Index Cond 精确范围），但库排序规则 `en_US.utf8` 下 `~` 的权重让上界失效（实测合法单号全被过滤掉），
    已弃用改回 `LIKE`；
  - 日期范围走 `data_dim_settlement_order_line_org_day_idx (org, order_bizday)`；
  - 默认近 30 天约 3.7 万行 / 7,500 单，毫秒~几十毫秒级。全史（无日期过滤）靠索引只扫，速度可接受但不作默认。

返回 `{ items: SettlementOrderSummary[], total, page, size }`：

```ts
export interface SettlementOrderSummary {
  orderNo: string
  source: 'transfer' | 'wholesale'
  storeCode: string
  storeName: string
  bizday: string                 // YYYY-MM-DD（业务日期）
  createTime: string | null      // 制单时间
  outTime: string | null         // 出库时间（= 源单审核时间）
  lineCount: number              // 明细行数（商品 × 批次）
  quantity: number | null        // 数量合计
  amountMinor: number | null     // 金额合计（整数分 = round(sum(money) × 100)）
}
```

### 3.2 `GET /settlement-orders/:orderNo`

- `orderNo` 形状 `/^(MO|WO)[0-9]{6,}$/` ⇒ 否则 400 `INVALID_ORDER_NO`；无行 ⇒ 404 `NOT_FOUND`。
- 返回 `SettlementOrderDetail` = 摘要字段 + `lines: SettlementOrderLine[]`（`order by item_code, lot_no, line_key`）：

```ts
export interface SettlementOrderLine {
  itemCode: string
  itemName: string | null
  lotNo: string                  // 空串 = 源无批次
  lineKey: string
  unitName: string | null
  quantity: number | null
  priceMinor: number             // 基本单位分价
  amountMinor: number | null     // 行金额（整数分）
}
```

## 4. 控制台页面（`modules/aftersales/console/orders/index.tsx`）

- `console/index.tsx` 的 `TABS` 加 `{ key: 'orders', label: '订单' }`（排在「工单」之后），manifest
  `frontend.console` 加 `/console/aftersales/orders` 项（title「订单」），并用 `gen-console-registry.mjs` 重生成 registry。
- **筛选栏**（卡片内）：关键字 Input（placeholder「单号 / 商品名称或编码」，回车或点「查询」才发请求）、
  类型 Select（全部/调出单/批发单）、门店 Select（可搜索、可清空，选项来自 `GET /stores`，复用 `useAllStores`，标签同人员页含外部客户标记）、
  业务日期 `RangePicker`（默认近 30 天：`[今天-29天, 今天]`，可清空查全史）、`查询` 主按钮、`重置`。
- **列表**：`ListCard` + `Table`（服务端分页，页大小 20/50/100，`showSizeChanger`）；列：
  单号（`Typography.Link`，点开抽屉）、类型（调出单/批发单）、门店（名 + 小字编码）、业务日期、出库时间、
  明细行数、数量合计、金额合计（`formatMinor`）。
- **抽屉明细**：`Drawer`（宽 720）：单头 `Descriptions`（单号、类型、门店、业务日期、制单时间、出库时间、
  明细行数、数量合计、金额合计）+ 明细 `Table`（商品编码、商品名称、批次号、单位、数量、单价、金额、行键）。
  加载中 `Spin`，错误 `Alert`（`messageOf`）。
- **空态**（console-ui §3）：无筛选且无数据 ⇒「还没有结算单数据。数据面发布后会出现在这里。」；
  有筛选无结果 ⇒「没有匹配的结算单，请调整筛选条件。」；加载失败给可重试提示（保留 `Alert`）。
- 错误码文案：console `lib/api.ts` MESSAGES 增 `INVALID_SOURCE: '类型筛选不合法'`、`INVALID_ORDER_NO: '订单号不合法'`（`INVALID_DATE` 已有）。

## 5. 改动清单

| 文件 | 改动 |
|---|---|
| `modules/aftersales/routes/settlement-orders.ts`（新） | 两个只读接口 + 查询解析（导出纯函数供单测） |
| `modules/aftersales/index.ts` | 注册 `registerSettlementOrders` |
| `modules/aftersales/manifest.yaml` | `api.internal` 两条；`frontend.console` 加 `/console/aftersales/orders` |
| `modules/aftersales/api-types.ts` | `SettlementOrderSummary` / `SettlementOrderDetail` / `SettlementOrderLine` |
| `modules/aftersales/console/orders/index.tsx`（新） | 订单页（筛选 + 列表 + 详情抽屉） |
| `modules/aftersales/console/index.tsx` | TABS / PAGES 加 `orders` |
| `modules/aftersales/console/lib/api.ts` | 两个错误文案 |
| `apps/web/src/console-registry.gen.ts` | 生成器重生成 |
| `modules/aftersales/routes/settlement-orders.test.ts`（新） | 路由真库用例 |
| `modules/aftersales/console/orders/index.test.tsx`（新） | 页面单测 |
| `docs/superpowers/specs/2026-10-09-500-ticket-settlement-price-design.md` | §6.1 增记管理端读面（指向本稿） |

## 6. 验收

- 路由（真库）：
  - 无筛选列表按单聚合（多行合并为一行，`lineCount`/`quantity`/`amountMinor` 正确），按 `order_bizday desc, order_no desc`；
  - `q`=单号前缀（大小写不敏感）只命中该前缀的单；`q`=商品编码/名称命中对应订单；`q` 含 `%`/`_` 当字面量；
  - `source` / `storeCode` / `from` / `to`（含单端、非法日期 400）；分页与 `total`；
  - 外部客户门店的 `storeName` 取 `v_aftersales_store` 登记名；
  - 详情：行按 `item_code, lot_no, line_key` 排序，金额/单价正确；非法单号 400；不存在 404；
  - `aftersales:manage` 声明（manifest 双向核对用例自然覆盖；模块测试里两路由与声明一致）。
- 页面单测（happy-dom）：默认请求带近 30 天日期；列表渲染各列（含金额格式化、类型中文）；搜索/重置发对请求参数；
  点单号开抽屉并渲染单头与明细行；空态文案两种；接口错误显示 Alert。
- 本地浏览器走一遍：售后管理 → 订单 → 列表显示、筛选（单号、门店、日期）、打开抽屉看明细。
- 部署后生产：`GET /settlement-orders?q=MO3120992612160053` 命中 AS-00000056 挂的那张单，详情含行与出库时间。

## 7. 不做

- 每行一个批次行（不按单聚合）的列表形态。
- 导出、排序自定义、按状态筛选（取价面只含已审行）、关联工单列。
- 移动端入口或工单页跳转链接（可另议）。
- 新索引/迁移（现有主键与 `(org, order_bizday)` 索引已够）。
