# 独立账套客户登记为售后提报主体（外部客户门店）

> 日期：2026-12-18　状态：已批准（人裁：方案 B 种子登记、不做管理界面、不加采集管线；issue #3313）
> 上游：`2026-10-09-500-ticket-settlement-price-design.md`（取价面 + 客户→门店对照表 §5）；
> `2026-11-23-platform-data-constitution.md`（发布物/稳定视图）。

## 1. 问题（生产实测，2026-12-18）

山海有两家客户是**独立账套**的使用者——不是 3120 也不是 64188 的分支机构，只是 3120 的批发客户：

| 客户名（3120 客户档案） | 客户类型 | client_fid | 近 30 天批发出库 |
|---|---|---|---|
| 腾冲1店 | 合作商家 | `003120990000250` | 35 单 / 103 行 / ≈¥21,988 |
| 芒市1店 | 合作商家 | `003120990000248` | 33 单 / 93 行 / ≈¥19,387 |

它们与 64188 门店维里的「品品甜保山腾冲1店」「品品甜德宏芒市1店」是**不同客户**（客户档案两边各一条，
后者类型「甜选」；64188 的 100 家门店里 97 家靠客户名 = 门店名自动挂进取价面）。

**为什么提不了单**：

- 售后的「门店」只认门店维 `data.dim_branch`（3120 + 64188 的分支机构，375 家）。独立客户不在里面 ⇒
  登记页搜不到门店，后台新建员工也选不到。
- 它们的批发出库单（WO）在发布取价面时因「客户挂不到门店」被丢弃（发布日志「未映射批发客户 304 个」即此类）。

数据本身都在：批发出库明细、客户档案、商品均已采集。**缺的只是「这家客户算一个提报主体」这一层身份**，不需要新采集管线。

## 2. 设计

### 2.1 概念：售后提报主体 = 门店维 ∪ 外部客户

- **门店**：门店维里的分支机构，不变。
- **外部客户**：3120 的批发客户里被**登记**为提报主体的那几家。它**不是门店**——不进 `data.dim_branch`、
  不进门店画像、不计入门店数、其他模块零感知。它的提单金额依据 = 3120 发给它的批发出库单。

为什么是「登记」不是「自动识别」：未映射客户有 304 个，绝大多数是个体订购、友商、内部部门，
不该出现在门店搜索里。谁算提报主体是业务判断，显式登记。

### 2.2 登记：扩展既有对照表（一张表，一行 = 一家）

`data.client_store_override`（#500 §5 的「批发客户→门店人工对照表」，生产目前 0 行）加两列：

```sql
alter table data.client_store_override
  add column if not exists store_name text not null default '',
  add column if not exists enable    boolean not null default true;
```

语义（**订正 #500 spec §5 与 015 迁移头注**）：

| 行的形态 | 含义 |
|---|---|
| `store_code` 是门店维里已有的编码 | 普通对照（原语义，不变）：客户挂到那家门店 |
| `store_code` 不在门店维里且 `store_name <> ''` | **这一行定义一个外部客户门店**，名字取 `store_name` |

编码规则：`X` + client_fid（如 `X003120990000250`）。稳定、唯一、满足各处
`[\p{L}\p{N}_-]{1,64}` 的门店编码形状，且不会与门店维编码相撞。

### 2.3 统一读面：稳定视图 `data.v_aftersales_store`

```sql
create view data.v_aftersales_store as
select b.org, b.code, b.name, b.enable, b.address, b.phone, 'branch'::text as kind, b.source_book
  from data.dim_branch b
union all
select o.org, o.store_code, o.store_name, o.enable, null, null, 'external'::text, null
  from data.client_store_override o
 where o.store_name <> '' and o.enable
   and not exists (select 1 from data.dim_branch b where b.org = o.org and b.code = o.store_code);
```

- 列形状与门店维一致（`code / name / enable / address / phone`），多一列 `kind`。
- 售后里原来读 `data.dim_branch` 判「门店存不存在 / 列门店」的 **7 处** SQL 改读它；
  `GET /stores/profile-options` 的门店计数仍读门店维（门店画像只对门店）。
- manifest `dataDependencies` 登记 `data.v_aftersales_store`，`scripts/data-dependencies.lock.json` 同步。

### 2.4 出库单挂接：发布脚本的对照分支（订正：2026-12-18 生产实测后必须修一处）

`publish-dims.mjs` 的 WO 分支本来就**先查对照表**。登记后这两家的 WO 行以 `X…` 为门店编码进取价面
（`store_name` 在面里为空，无消费方）。

> **订正（#3315）**：本稿初版写的是「发布脚本不改」，**上线当晚被证伪**。第一次登记后手动跑发布
> （run 92274）死在取价面这一步：`(PGDuckDB/CreatePlan) Not implemented Error: Could not convert
> DuckDB type: UNKNOWN to Postgres type`。原因是对照表非空时脚本走 `unnest($1::text[], $2::text[])`
> + **绑定参数**，而 pg_duckdb 的规划器不吃带参数的查询（#2491/#2494/#2497 早有同款结论，这条分支漏改）。
> 对照表自 #500 起一直是空的，这条分支从未在生产跑通过；CI 的库是普通 PG，测不出跨引擎计划问题。
> 修复：对照表一律**内联成字面量 `VALUES`**，整条取价面 SQL 不带任何绑定参数；对照值过白名单
> （字母/数字/_/-，1–64 位）才拼，否则抛。真库对照：旧 SQL 带参数复现同一报错，新 SQL 正常出数。
> **教训**：改了「只在某个表非空/某个开关打开时才走」的分支，合并前必须在**真引擎**上把那个分支
> 真的走一遍——CI 绿对它没有任何证据力。下一轮 `data.publish_dims` 生效，未映射清单少两家。

### 2.5 品牌 / 等级 / 归属

- 品牌：外部客户无门店画像 ⇒ 取商品级品牌，没有则「未分类」（既有 fail-open 逻辑，不改）。
- 等级：「未分级」。
- 归属一致性、员工门店链（`employee_store.store_code = X…`）沿用现有结构。

### 2.6 后台展示

- 门店列表：外部客户带「外部客户」标签；品牌/等级标签**只读**（它不在门店画像视图里，点了也存不上）。
- 人员页门店多选框：外部客户在选项标签后带「外部客户」，避免被当成普通门店误选。
- 移动端零改动：登记页按名字精确搜索（「腾冲1店」）即命中。

### 2.7 登记工具：CLI（不是迁移种子）

`scripts/aftersales-external-store.mjs`：

```sh
# 平台 server 容器里跑（DATABASE_URL 在手）
pnpm exec tsx scripts/aftersales-external-store.mjs list <org>
pnpm exec tsx scripts/aftersales-external-store.mjs upsert <org> --client-fid <fid> --name <name> [--code <code>]
```

- `upsert`：幂等（`on conflict (org, client_fid) do update`）；校验编码形状、名字非空；
  **编码撞门店维 ⇒ 拒绝**（那是普通对照，不该带名字）；写 `platform.audit`
  （actor `cli:aftersales-external-store`，action `aftersales.external_store.upsert`）。
- `list`：列出已登记的外部客户及其在取价面里的 WO 行数 / 最近业务日（登记后没发布一眼可见）。

为什么不是迁移种子里写死：仓内没有把租户字面量写进迁移的先例；租户级运维数据一律走 CLI + 审计
（`scripts/platform-admin.mjs` 同形）。两条命令记进 runbook。

### 2.8 迁移全量重跑的坑

`v_aftersales_store` 依赖 `data.dim_branch` 与 `data.client_store_override`，而 009 / 015 这两个迁移是
「drop 后重建」。全量重跑（部署、`check-data-dependencies` 的一次性库、测试）时必须**先摘掉视图再 drop 表**，
否则报 `cannot drop table … because other objects depend on it`。009 已有同款处理（`v_store_profile`），
照它加一行；015 同样加一行。

## 3. 改动清单

| 文件 | 改动 |
|---|---|
| `modules/data/migrations/063_aftersales_store_view.sql` | 新增：对照表加两列 + 建视图 |
| `modules/data/migrations/009_dim_tenant_view.sql`、`015_client_store_override.sql` | drop 表前先摘视图；015 头注订正语义 |
| `modules/aftersales/manifest.yaml`、`scripts/data-dependencies.lock.json` | 登记新依赖 |
| `modules/aftersales/routes/masterdata.ts`、`registration-guest.ts`、`ticket-guest.ts` | 7 处读门店维改读视图 |
| `modules/aftersales/api-types.ts` | `StoreItem.kind` |
| `modules/aftersales/console/stores/index.tsx`、`console/employees/StorePicker.tsx` | 外部客户标签 / 只读 |
| `scripts/aftersales-external-store.mjs`（+ 单测） | 登记工具 |
| `deploy/aftersales-onboarding.md` | 外部客户登记步骤 |
| #500 spec §5、015 头注 | 对照表语义订正 |

## 4. 验收

- 迁移：对照表两列就位；视图 = 门店维 + 启用的外部客户，门店维已有的编码不会被重复列成外部客户；
  data 模块「迁移 SQL 不记账连跑两遍」仍绿。
- 路由（真库）：登记一家外部客户后——
  - 访客按名字精确搜索能搜到；员工登记提交它的编码 ⇒ 201；不存在的编码仍 400 `STORE_NOT_FOUND`。
  - 后台新建员工挂它的编码 ⇒ 201 且落 `employee_store`。
  - 提单：门店 = 外部客户、挂一条 WO 取价行 ⇒ 201，工单 `store_name` 是登记名、金额按 WO 价。
  - `GET /stores` 该行 `kind='external'`，门店行 `kind='branch'`。
- 发布：登记后跑一轮 `data.publish_dims`，取价面出现 `X003120990000250` / `X003120990000248` 的 WO 行。
- 本地浏览器：门店列表带「外部客户」标签且画像标签不可点；人员页门店下拉能选到它。

## 5. 不做

- 管理界面（第三个客户出现、需要自助时再做）。
- 外部客户的品牌 / 等级门店画像。
- 面里外部行的 `store_name`（发布脚本只修了对照分支的绑定参数这一处，见 §2.4 订正；`store_name` 仍留空）。
- 自动把「客户类型 = 合作商家」全部登记为外部客户。
- 这两家在无极花名册里的员工导入（#3224 的 3 人）：登记后可自助登记，或另议带映射重导。
