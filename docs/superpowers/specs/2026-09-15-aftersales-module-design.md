# platform-core 第一个真业务模块：售后域（wuji 迁移）：设计

> 本文是「售后管理从无极平台（wuji）迁入 platform-core 作第一个 L1 业务模块」的**规划稿**。
> **状态：设计定稿（2026-09-15 brainstorming 四问 + 三节逐节确认），未落实施。**
> 工作铁律：实施中任何方向/范围调整，先改本文再动码。

## 0. 背景与决策链

### 0.1 源系统事实（2026-08-30 pi 会话完整分析，本节为自足摘要）

源 = `wuji-1`（PC 管理端 ~2.3 万行）+ `wuji-2`（移动端 H5 ~1 万行），无极低代码平台上的
Vue 3 + TS + TDesign 项目，山海一果业务，双端共用一套库（21 个数据源表）。两大版块：
**售后管理**（规则/工单提交/处理/审批）+ **商品接龙**（批次/点单/购物车/订单）。

分析的黄金结论——**平台耦合度极低**：3.3 万行代码对无极的依赖只有 3 包 7 方法
（`@wujibase/wuji-data` 的 DBObject 统一 DSL：query×122/update×57/delete×29/create×26/
count×17/getById×3；`@wujibase/wuji` 的 Message/Confirm/getCurrentUser 等运行时工具；
`@wujibase/wuji-upload`），无编译期魔法——整包代码可原样搬进标准 Vite 工程。
已知隐患（迁移时根治，不带走）：移动端重复提交靠 300ms 防抖、无后端事务、老数据二义
（工单 `product_name` 存 ID 或名称、`store_selection` 存门店 ID 或名称）。

原分析的迁移目标是 data-analysis；本 spec 改落 **platform-core**（作第一个 L1 模块，
随 spec-3 试点在客户机交付）。落点差异已在决策时摆明：无 PostgREST/RLS/主数据对齐红利，
console 是 React（Vue 只能走 userApp），换取模块协议 + 统一管理台 + spec-3 交付链。

### 0.2 brainstorming 四问（2026-09-15）

1. **PC 管理端归宿：React 重写进 console**（统一管理台卖点，~2.3 万行 UI 重写，逻辑复用）。
2. **首发域：售后先行**（流程简单风险低；接龙实时业务——购物车并发/库存锁/cron——二期立项）。
3. **移动端身份：保留微信 openid**（店员零习惯改变；auth-core 新增公众号静默授权路）。
4. **存量数据：全量迁移**（工单/规则/员工/门店/商品/订单档案表 + open_id 锚）；
   **附件存量不搬运**（历史引用保持 COS 原值原地，新附件全走 ZOS）。

方案取舍：**A（域 API + 定制 shim）**选定——后端写正经 REST API，wuji-2 的 shim 手工映射
DBObject DSL → 域 API；否决 B（通用数据网关）——表级粗粒度权限违背平台细粒度声明哲学，
通用网关自身成为新协议面，省几百行 shim 抵不上。

### 0.3 「迁移即重构」原则（用户拍板，2026-09-15 补）

无极平台可改的只有前端——原项目大量逻辑是「前端直调数据源、无数据库事务」的多步编排
（逐条 await 链、前端算金额、全量拉取+前端过滤、前端防抖扛并发）。**迁移不是翻译这些
模式，是按标准开发范式重构**：

- **前端多步编排 ⇒ 收敛为后端单端点 + 数据库事务**；shim 只映射「旧调用面 → 新 API」，
  不保留旧的无事务语义（shim 是兼容入口，不是问题搬运器）。
- **服务端权威计算**：金额（按规则比例/固定额）一律服务端算并落库；前端传来的金额只作
  展示参考，**永不信任**。
- 全量拉取 15000 条 + 前端过滤 + 分批并发限流（wuji-1 模式）⇒ 服务端分页/过滤/聚合。
- 标准范式配套：输入校验 zod、错误码规范、状态机/金额计算/幂等**必须有单测**（wuji 零
  测试，目标平台测试门禁 testing.md C1–C7 照走）。

## 1. 模块拓扑、主数据归属、身份

### 1.1 拓扑

```
modules/aftersales            ← 售后域模块（通用产品模块，不带客户前缀——多客户复用）
  ├─ manifest.yaml             ← id: aftersales（=DB schema =API 前缀，三同纪律）
  ├─ index.ts                  ← 域 API（§2）
  ├─ console/                  ← React 管理端（重写 wuji-1 售后部分，§3.1）
  ├─ mobile/                   ← wuji-2 Vue 原样迁 + shim（frontend.userApp 声明）
  └─ migrations/               ← 售后域表
接龙 modules/groupbuying       ← 二期另行立项（本 spec 只留边界）
```

### 1.2 主数据归属

门店/商品/员工/区域等双版块共用表：**试点期放 `aftersales` schema，按「可搬迁」纪律设计**
——通用资源名（`/stores /products /employees`）、表不掺售后语义；接龙立项时**有真实第二
消费者了**再决定是否抽独立档案模块（YAGNI；现在抽是过早抽象）。

### 1.3 身份（两类用户，2026-09-15 用户订正：移动端是外部客户，非内部员工）

> ⚠️ **本节身份模型已被 2026-10-10 账户统一设计取代**（门店员工建 Casdoor 账户 + 本地绑定表），
> 访客 session 降级为中间态：见 `2026-10-10-aftersales-account-unification-design.md`。下文保留原文存档。

- **内部员工**（PC console / 企微内）= Casdoor 现成路（password / wecom），不动。
- **外部客户**（移动 H5，面向公众）= **新增 `wechat-oa` 访客登录路**：公众号静默授权
  （snsapi_base）→ code 换 openid → 签**访客 session**（sub = openid、org = 租户、
  scopes = `['aftersales:guest']`，按租户订阅模块发放）——**不建 Casdoor 账号**（外部
  用户不进内部 IdP）。fail-closed 语义：登录只认 openid 身份，**业务资格由模块判定**
  （openid↔客户↔门店绑定与审批状态是模块数据，沿用 wuji-2 既有流程随迁）；宿主登录路
  **零跨模块 schema**（B1 干净）。租户行新增公众号配置（`wechat_oa_app_id/secret` 两列，
  形态仿 wecom 三参）；**wechat-oa 不是 console 登录 tab**（外部客户不进登录页）——路由
  启用判定 = 租户行公众号配置存在，不动 `login_methods` 白名单与前端 METHOD_LABELS。
  auth-core 新增公众号 OAuth（B2 边界内，认证代码只进 auth-core）。回调失败留痕与企微母本
  （auth-wecom）有一处**有意分叉**：code 被拒（微信 200+errcode 形状）的 BAD_CODE **写
  audit `login.fail`**（detail `via=wechat-oa, reason=no-openid`，actor 用显式匿名桶
  `wechat-oa-anon`——openid 未知，占位串与真实 openid 约定的 o 前缀无碰撞面），而企微路的
  BAD_CODE 只计数不写 audit（拿不到可信 actor）；理由：访客路没有 NO_ACCOUNT/JIT 后续分支，
  no-openid 是它唯一的内容物失败，不留行则零痕迹——后人勿以「统一口径」为由抹掉这行 audit。

**访客 scope 发放机制（协议小扩展）**：manifest 增可选字段 `guest: { scope: string }`——
模块声明自己的访客码（声明即授权的延伸）；wechat-oa 回调签访客 session 时，scopes =
**该租户已启用模块**声明的 guest 码集合（未启用/未声明 ⇒ 无码；停用模块的移动端 API 由
既有闸门 404 + 门卫 403 自然闭合）。访客 session 的 **scopes 刷新同样不查 Casdoor**（openid
在 Casdoor 无账户，查了必命中「用户不存在→清会话」，7 天 TTL 实际活不过 5 分钟），改按
该租户已启用模块的 guest 码重算重签——「停用模块即掉码」的语义因此在 session 层延续。
M1 落协议字段与发放逻辑，M2 的 aftersales manifest
声明 `guest: { scope: aftersales:guest }`。

## 2. 数据模型、域 API、附件

### 2.1 数据模型（`aftersales` schema；全部带 `org` 列——spec-1 租户隔离约定的规模化实践）

| 表 | 来源（wuji 数据源） | 说明 |
|---|---|---|
| `ticket` | after_sales_work_order | 编号/商品/门店/金额类型（按比例\|固定）/金额/附件引用/状态机（待处理→已处理\|已驳回）/处理人 |
| `ticket_rule` | after_sales_rule | 比例/固定额；工单实时算金额 |
| `ticket_attachment` | after_sales_work_order 的 `damage_images`（数组/字符串混用，归一后展开） | 附件对象键（ZOS `object_key`）+ 类型/大小/上传者。**`ticket_id` 可空**——§2.3 的预签名发生在工单落库**之前**（移动端先传图后提交），那一行先以 `client_request_id` 落库；提交工单时按 `(org, client_request_id)` 认领。唯一索引 `(org, object_key)` |
| `store` / `product` / `employee` / `region` | 共用主数据 | 「可搬迁」纪律；`employee.open_id` 是移动端身份锚。**M2a 建这四张**（各有源表） |
| `employee_approval` | employee_info_approve | **登记/变更申请**（M3b-1，见 §2.5）：`org / open_id / approve_type(register\|change) / status(pending\|approved\|rejected) / old_info jsonb / new_info jsonb / created_at / decided_at / decided_by`。**防重靠部分唯一索引** `unique(org, open_id) where status='pending'`——源里「您已有待审批的申请」是**前端判**的，这里由库保证 |
| `employee_store` | employee_info.store_info（**逗号分隔多门店串**） | **员工↔门店多对多**（M3b-1，见 §2.5）。源侧是多门店串、平台原为 `employee.store_id` 单值 FK ⇒ **规范化成关联表**；M2b 把串拆成行 |
| `department` | 共用主数据（§0.1 原表清单的一行） | **建表归 M2b**（2026-09-15 定）：§3.3 的 14 张源表清单里**没有部门表**，M2a 既无源可映、又无 API 消费者（§2.2 主数据面只有 stores/products/employees）——建它等于照猜写 DDL，与 `archive_*` 同一条规矩 |
| `archive_order` / `archive_order_item` | group_buying_order(_item) 存量 | **只读档案表**：保工单关联订单展示/查询完整，无业务 API；接龙二期另起活表。**建表归 M2b**（2026-09-15 定）：它们唯一的消费者就是 M2b 的迁移脚本，而 `group_buying_*` 的字段清单**至今没有实测样本**（§3.3 只测得行数与几处类型异常）——M2a 建它等于照猜写 DDL。M2a 侧只留 `ticket.related_order` 引用列；M2b 拉样后建表，字段按样本定 |

> **拍板记录（2026-09-22）·历史附件不迁行**：`ticket_attachment` **只装新 ZOS 附件**——
> 历史附件（无极 COS）**不进该表**。上表 `ticket_attachment` 行的「`damage_images` 归一后展开」
> 描述的是**新数据路径的形状**，不构成把存量 `damage_images`（COS URL）迁进该表的依据——
> COS URL 进 `object_key` 会被 ZOS presign **签错桶**（本拍板消除该行与 §2.3「COS 原值原地」
> 的矛盾）。历史附件在无极系统查看；后续如需外链展示**另立题**。

> **拍板记录（2026-09-22）·`department` 移出 M2b**：上表 `department` 行的「建表归 M2b」
> **不再成立**——§3.3 的 14 张源表无部门表，**无源可迁**，M2b 不建不迁 `department`；
> 真需要部门数据时**另立项**。

> **落地注记（2026-11-26，工单页对齐无极）**：`ticket` 表补四列/改两型——
> `damage_quantity` 整数 → `numeric(12,2)`（移动端已按两位小数收）；`basic_quantity` 整数 →
> `numeric(14,6)`，**建单时冻结所选结算行的数量**（与 `data.dim_settlement_order_line.quantity`
> 同精度，让按比例退款真正生效）；新增 `opinion`（处理人售后意见，与店员填的 `remark` 分开）
> 与 `watermark_at date`（水印时间）。迁移 `010_ticket_console_fields.sql` 幂等，存量单
> `basic_quantity` 保持 0、不跨表回填。正典见
> `2026-11-26-ticket-console-wuji-alignment-design.md` §1。

**金额表示（2026-09-15 定）**：目标表金额**一律整数分**（列名 `_minor` 后缀或注释标明），
**永不浮点**——§0.3 服务端权威计算的前提（浮点累加会在对账时变成假的差额）。源侧单位
（分/元）的解释**不在这一层**，只发生在 §3.3 的迁移脚本一处转换里。

### 2.2 域 API（方案 A，manifest 逐条声明，门卫 fail-closed）

```
工单   GET/POST /tickets、GET /tickets/:id、POST /tickets/:id/process
       GET /tickets/counts、POST /tickets/:id/quote（2026-11-26）
       GET /tickets/export、GET /tickets/export-manifest、POST /tickets/batch-delete（2026-11-26）
规则   GET/POST/PUT/DELETE /rules
主数据 GET /stores、GET /products（搜索）、GET/POST /employees、POST /employees/:id/approve
登记   GET /employee-approvals、POST /employee-approvals/:id/decide（管理面）
       GET /guest/me/registration、POST /guest/employee-approvals、GET /guest/products（访客面）
附件   POST /attachments（元数据→预签名 PUT URL）、GET /attachments/:id（校验→预签名 GET URL）
```

**路径按 scope 分面（2026-09-15 定，协议硬约束推出来的）**：平台协议里**同一个
`(method, path)` 只能声明一次**（重复声明被 schema 拒绝，否则门卫判定二义），而一条声明只带
**一个** scope。于是「管理端看全部工单」与「访客看自己的工单」**不能共用 `GET /tickets`**
——必须分路径。访客面统一收进 `/guest/*` 前缀：

| 面 | scope | 端点 |
|---|---|---|
| 管理端 | `aftersales:manage` | `GET /tickets`（分页/筛选）· `GET /tickets/counts` · `GET /tickets/:id` · `POST /tickets/:id/quote` · `POST /tickets/:id/process` · `GET /tickets/export` · `GET /tickets/export-manifest` · `GET/POST /rules` · `PUT/DELETE /rules/:id` · `GET /stores` · `GET /products` · `GET/POST /employees` · `POST /employees/:id/approve` · `PUT /employees/:id`（2026-12-17：后台直接编辑档案） · `GET /attachments/:id` · `GET /employee-approvals` · `POST /employee-approvals/:id/decide` |
| 管理端（高危） | `aftersales:delete` | `POST /tickets/batch-delete`（2026-11-26：单独权限码，默认无人持有；不限状态；逐单事务 + 审计 + 附件清理） · `DELETE /employees/:id`（2026-12-17：删除员工档案，同一档高危写；清门店链 + 审计前像） |
| 访客端 | `aftersales:guest` | `GET /guest/tickets`（**只回自己的**，按 `identity.userId`＝openid 过滤）· `GET /guest/tickets/:id` · `POST /guest/tickets`（提交）· `POST /guest/attachments`（元数据→预签名 PUT URL）· `GET /guest/me/registration`（我的登记 + 我的门店 + 有无待审）· `POST /guest/employee-approvals`（提交登记/变更）· `GET /guest/products`（选商品；见 §2.5）· `GET /guest/stores`（选/查门店；见 §3.2） |

分面而非靠「同一个 handler 里判 scope」是**故意的**：门卫按声明逐条判定，一个端点一个 scope
是协议保证的性质；把两套权限塞进一个 handler 等于在模块里重造一套判定，正是 §0.3 要消灭的
「前端式编排」。`/guest/*` 的租户与身份仍由宿主注入（访客 session 的 `org` = 租户、
`sub` = openid），模块侧只多做一件事：**读写一律再按 `submitter_openid` 收窄**。

**scope 分层**（身份两类用户的落点）：移动端端点（提交工单/查自己的工单）声明
`aftersales:guest`（访客 session 发放）；管理端点（处理/规则/员工/审批）声明内部码
`aftersales:manage`——门卫**零改动**（identity+scope 判定照旧），访客身份进既有 identity
结构；`ticket` 提交者字段 = openid（外部客户标识，可选关联门店）。

**并发与幂等**（§0.3 的落点）：处理动作用状态机条件更新（`update … where status=待处理`，
影响行数 0 ⇒ 409）；工单提交带客户端幂等键（后端去重，不再靠前端防抖）；处理端点按
`ticket_rule` **服务端重算金额**；工单提交/员工审批等多步写一律单端点单事务。

### 2.3 附件 → 天翼 ZOS 直连

- 存储 = **天翼 ZOS**（S3 兼容、path-style、SigV4；公司现成端点体系如 xinan1 区域）。
  WeKnora 实测结论背书：ZOS S3 兼容可用（当年 duckle 403 是 duckle sink 能力空白，非 ZOS 问题）。
- 存储工具 `modules/aftersales/storage.ts` 模块内自持（标准 S3 客户端 + 自定义 endpoint），
  第二个消费者出现再抽公共包。
- **预签名直传是必选而非优化**：移动端附件是手机拍的图片+视频，平台全局 bodyLimit ~1MiB，
  视频过服务器必炸。字节全程不过平台；上传换预签名 PUT（短 TTL），下载经 scope 校验换
  预签名 GET（短 TTL）。
- **凭证放哪 —— 分两阶段（2026-09-16 裁定「方向 C」）**：
  - **M2a 已落地的形态**：进程 env `AFTERSALES_ZOS_ENDPOINT/REGION/BUCKET/ACCESS_KEY/SECRET`
    （B9 声明 + openship isSecret）。**该形态只对【单租户部署】成立**——一客户一部署
    （＝ spec-3 试点的交付形态），一个进程只服务一个租户，全局一份配置即正确。
  - **目标形态（M3c 收口）**：**每租户可配**——凭证落**租户行**，与 §1.3 公众号
    `wechat_oa_app_id/secret` **同构**；env 退化为**平台默认**（租户未配时用平台桶）。
    **「启用判定」判的是「是否 BYO」（2026-09-16 裁定 (a)）**：租户行有配置 = 该租户自带存储，
    无 = 用平台桶；**「启用」是运营/UI 概念，不影响 503 语义**——配了但连不上，照样由模块回 503。
    （本节旧措辞「启用判定 = 租户行存储配置存在」与同段的「env 作兜底」并存时**自相矛盾**：无配置
    的租户经由平台桶照样有可用存储，那句判的到底是什么？已按裁定 (a) 写准。）
    **为什么必须收**：`.env` 是**进程级**、而 `createRouter` 又是**装载期只调一次**
    ⇒ 多租户只能共用一个桶 + 一套 AK/SK：做不到租户自带存储（BYO）；一把密钥泄露
    ＝**全租户爆炸半径**；也无法按租户归集存储成本。
    **注意隔离本身没破**（下方 key 规范带 `{org}` 段，且每次读都 `where org = $1`、
    预签名由服务端按 DB 行生成）——缺的是**可配置性**，不是隔离。
  - **M3c 的前置（架构先行）**：`ModuleContext` 目前**只有 `pool`**
    （`packages/platform-sdk/src/module.ts`），且 `createRouter` 在装载期只调一次
    ⇒ 宿主需**按请求**注入租户配置（照既有 `identity` 的做法：宿主中间件写进请求上下文，
    模块 `c.get(...)` 读）。这是**模块接入协议的扩展** ⇒ **先改 `docs/architecture.md` +
    `docs/module-protocol.md`，再动码**。（**2026-09-16：文档已落**——`architecture.md` §4.3 +
    §5 第 9 条、`module-protocol.md`「租户级配置注入」；**码仍未动**，见 §7 修订记录。）
- key 规范 `aftersales/{org}/{ticket_ref}/{uuid}`（key 不用裸 `=` 等需编码字符）。
- **`{ticket_ref}` 不是工单的库内主键，是客户端自带的幂等键**（2026-09-15 定，写 M2a 计划时落实）：
  移动端的顺序是**先传图、后提交工单**（选照片→上传→提交），预签名发生在工单落库**之前**，
  那一刻没有任何库内 id 可拼。故该段放客户端生成的 `client_request_id`——它同时就是 §2.2
  要求的提交幂等键（`ticket` 表 `unique(org, client_request_id)`）。工单主键仍由库自增，
  两者互不替代（幂等键由客户端持有，主键由库持有）。
- **附件存量不搬运**：历史工单附件引用保持 COS 原值（无极 COS 账号保活可读；客户不在意
  历史凭证则可标记不可看——交付时按客户意思二选一）；新附件全走 ZOS。
- ⚠️ **附件行需加 `storage_ref`**（2026-09-16 裁定①：**纳入 M3c 范围内，不另开一期**）：
  `ticket_attachment` 现在**只有 `object_key` 一列，没有 bucket / endpoint**，而预签名用的是
  **当次请求解析出的配置** ⇒ 租户的存储配置一旦变化（未配 → 配了自己的桶 / 换桶 / 换 AK 对应账号 /
  回滚清空配置），**存量行的下载链接会指向新桶** ⇒ `NoSuchKey`；客户端表现为「**附件打不开**」，
  而平台侧**静默**——预签名是纯本地计算、不发网络请求，平台发不出这个错
  （见 `docs/module-protocol.md`「租户级配置注入」的「兜底语义」）。
  ⇒ **写入附件行时记下写入当时的配置标识**（最小可用：`bucket` + `endpoint`），读时按它取配置。
  三个候选里这是**唯一不依赖人记性**的一条：「配置冻结」无法技术强制（平台不联网就不知道桶里有没有
  对象），「接受断链 + 人工迁移」与 `~/.claude/rules/common/deploy-verify.md` §3「别用容错掩盖失败」
  的精神相反。
  **代价如实记**：改 aftersales 的迁移 + 写入路径 ⇒ **跨出「纯协议」范围**，仍是 M3c 的一部分。
  ⚠️ **边界（`storage_ref` 解决到哪一步为止）**：它解决的是「**指向哪个桶**」（`bucket` + `endpoint`），
  **不解决「用哪套凭据读它」**——凭据是密钥、不进行。所以上面第三种触发场景（回滚清空租户行）里，
  桶是认得出的、凭据却没了，读旧对象仍可能失败；「换 AK 且换了账号主体」同理。
  这一类**只能靠保存时的连通性探测提示 + 人工处置**（探测见 `docs/module-protocol.md`「租户级配置注入」
  的「兜底语义」）。
  要不要把「读旧对象所需的凭据」也纳入 `storage_ref` 的表示（如记配置标识而非值，再靠配置历史回取）
  是**落地前待定的一个小决定**，写在实现计划里，本文不预设。

### 2.4 工单处理：金额规则与状态机（**源行为实证** → 服务端权威实现）

M2a 要复刻的业务内核。以下全部取自 wuji-1 源码**逐行实证**，不是推测：

**金额公式**（源：`src/pages/afterSalesWorkOrderManage.vue:687-697`，**当前在浏览器里算**）：

```
售后金额 = (报损数量 − 基本数量 × 售后比例) × 基本单价      // damage_quantity/basic_quantity/basic_unit_price
         → 负数取 0（Math.max(0, …)），四舍五入到分
```

语义：`基本数量 × 比例` 是**免赔门槛**，超出部分才赔。⇒ M2a 把它搬成服务端纯函数并落库
（§0.3「服务端权威计算」）；**前端传来的金额一概不采信**。

**2026-11-26 补（工单页对齐无极）**：公式**不变**，但此前 `basic_quantity` 建单时恒为 0
（没记所选结算行的数量）⇒ 比例形同虚设、选任何比例都赔全额。现在建单时把
`data.dim_settlement_order_line.quantity` 冻进 `basic_quantity`（`numeric(14,6)`），比例
真正生效；存量单保持 0、不跨表回填。处理动作同时补两件必填事实：`opinion`（处理人售后意见，
≤500 字，**不再覆盖**店员填的 `remark`）与 `watermark_at`（水印日期）。金额预览走新端点
`POST /tickets/:id/quote`，与处理共用 `resolveProcess`，前端不引入第二份公式。正典见
`2026-11-26-ticket-console-wuji-alignment-design.md` §2–§4。

**三态状态机**（源：`src/utils/enumConstants.ts:56-79` 为权威；`src/types/afterSalesWorkOrder.ts:60`
另声明了一个**含 `processing` 的 4 态版本，全仓从未写入过** —— 死声明，勿照搬）：

| 值 | 中文 | 处理动作 |
|---|---|---|
| `pending` | 待处理 | 提交时写入（`useAfterSalesWorkOrder.ts`；行号引用已失效，2026-11-23 门禁发现后改为不带行号） |
| `completed` | 已处理 | `ratio` / `fixed` 两条路 |
| `cancelled` | 已驳回 | `reject` 路（**金额强制归 0**） |

**金额类型 `after_sales_type`**（源：`enumConstants.ts:111` = `'ratio' | 'fixed' | 'reject'`）：

- `ratio`：按公式算，落 `after_sales_rate`（**小数比例，非百分数**）+ `after_sales_amount`。
- `fixed`：金额是**操作员输入值**，不是计算值 ⇒ 服务端**校验**（非负、整数分、上界）而非重算。
  这正是 §0.3「前端金额不采信」的**例外要写清**：固定额是业务输入，比例额才是计算值。
- `reject`：驳回，金额 0，状态 `cancelled`。

**两处源侧单位陷阱（M2a 必须按实证实现，别按注释）**：

- `ticket_rule.refund_ratio`：类型注释谎称「售后比例(%)」，**实存小数**——`AfterSalesRuleDialog.vue:138`
  载入时 ×100、`:166` 保存时 ÷100，且公式里直接当乘数用（`basic_quantity * refundRatio`）。
  精度实证：保存走 `.toFixed(4)` ⇒ 目标列定 `numeric(6,4)`。
- **工单域金额是「元」带分精度**：`basic_unit_price` 类型是 `number`（非 int），且公式末尾
  `Math.round(amount * 100) / 100` 是**按分的四舍五入**。⇒ §2.1「目标表整数分」的迁移换算
  在**工单域 = ×100**。**注意不外推到接龙域**（`group_buying_*.price:int` 是另一套，M2b 单独核）。

### 2.5 员工登记与审批（M3b-1，2026-09-16 收口）

**为什么有这一节**：M3b 经探查后**不是纯前端整迁**（issue #81）。移动端提交工单前那道
「必须是已登记的人」的闸门，其数据与端点**平台上都不存在**——`GET /employees` 等全在
`aftersales:manage` 面。本节点把这条链补齐。

#### 身份定性（用户 2026-09-16 澄清）

移动端**对外、面向加盟商**：**有限制**（不是任何人可提交），但**不是公司内部人员、不走 Casdoor**
⇒ 身份仍是 M1 的**访客 session**（`sub` = openid、`org` = 租户、scopes = `aftersales:guest`），
§1.3 的口径不变。**「有限制」落在业务数据上（有无已审批的登记），不落在 IdP 上。**

#### 两表流程（源行为实证 → 服务端实现）

源侧是**两表**（实读 `wuji-1/src/composables/useEmployeeApproveOperations.ts`）：
审批 `employee_info_approve` 记录 → 通过后**再写回 `employee_info`**（注册 `create` / 变更 `update`）。
M3a 的 console 员工页实现的是**单表简化版**（直接改 `employee.approve_status`）——本次**不改它**，
而是**补上申请表**并新增一个「申请审批」入口（见 §3.1）。

#### 三条实现纪律

1. **防重由库保证**，不是前端判：`unique(org, open_id) where status='pending'`（部分唯一索引）。
   源里那句「您已有待审批的申请」是**提交前查一次**的前端判定 —— 并发下会漏。
2. **差异计算放服务端**。源的 `submitApproval` 在**前端**逐字段 diff 后传 `old_info`/`new_info`
   ——按 §0.3 属「前端式编排」。平台的服务端本来就知道当前 `employee` 行 ⇒
   **客户端只表达「我要变成什么」（目标值），diff 由服务端算并落 `old_info`/`new_info`。**
3. **审批通过单事务写回**：注册 ⇒ 建 `employee` 行（`approve_status='approved'`）；
   变更 ⇒ 改行 + 重建 `employee_store` 关联。**与申请记录的 `status`/`decided_*` 同一事务**——
   不允许「申请已通过但 employee 没改」。

#### 多门店（规范化，不照搬）

源 `employee_info.store_info` 是**逗号分隔的门店串**（多选），平台原设计是 `employee.store_id`
**单值 FK**。移动端「我的门店」要出列表、源也支持多选 ⇒ **加关联表 `employee_store`**。
`employee.store_id` **保留为「主门店」（可空）**，避免改动 M2a 已上线的列语义；M2b 迁移时
把串拆成关联行、并挑一个作主门店。

#### 端点清单（5 个，全部逐条声明进 manifest）

| 端点 | scope | 语义 |
|---|---|---|
| `GET /guest/me/registration` | guest | **我的登记**（employee 行）+ **我的门店**（`employee_store` 展开）+ **有无待审申请** |
| `POST /guest/employee-approvals` | guest | 提交注册/变更；**body 只给目标值**；服务端算 diff；有待审 ⇒ 409 |
| `GET /guest/products` | guest | 选商品（搜索/分页）。**协议限制一条声明一个 scope** ⇒ 必须与 `GET /products` 分面（同 `/guest/tickets` 的理由） |
| `GET /employee-approvals` | manage | 申请列表（按 `status` 筛选） |
| `POST /employee-approvals/:id/decide` | manage | `{decision: approve\|reject}`；approve ⇒ 单事务写回 employee |

**M3a 的 `POST /employees/:id/approve` 保持不动**——它管的是「已有员工行的状态」，语义不同，
**加而不改**已上线的行为。

#### 管理端直接编辑 / 删除（2026-12-17，#3272）

**为什么补这一节**：两表流程（员工提交 → 管理员审批）上线后，员工调店这条路在生产**从未走通**——
已登记员工在应用内进不了登记页（只有未登记时才有「去注册」），后台人员页又只能新建与改审批态。
正典：`2026-12-17-aftersales-employee-admin-edit-and-mobile-entry-design.md`。

| 端点 | scope | 语义 |
|---|---|---|
| `PUT /employees/:id` | manage | `{ name, phone?, storeCodes }`：**直接生效 + 审计**，不进审批队列（管理员本身就是审批人）；同事务重建 `employee_store` |
| `DELETE /employees/:id` | `aftersales:delete` | 清门店链与员工行，审计带前像；工单按 openid 挂、不受影响 |

- **门店链的唯一数据源是 `employee_store`**：移动端「我的登记」读的是它，不是 `employee.store_code`。
  新建与编辑都同事务写两处（`store_code` = 第一个门店）。M3a 的「新建员工」此前只写 `store_code`
  ⇒ 后台建的员工在手机上没有门店——本次修。
- 两表流程**保留不动**：员工自助变更仍走 `POST /guest/employee-approvals`；移动端补「我的信息」入口
  （「我的工单」页门店行），登记页在变更审批中隐藏「编辑信息」。
- 门店搜索仍是整名/编号精确匹配（保密裁定 #2762 / #2772 未变）。

#### 明确不做

- **订单选择**：源的提交页要选 `outbound_detail` 出库单，而 `SubmitBody` **不收 `relatedOrder`**
  ⇒ 移动端**不选订单**；订单档案（`archive_order*`）本就在 §2.1 归 M2b
- **`wechatOpenidVerify.vue`**：它在**前端做微信 OAuth2**，而 M1 已在**宿主**做掉（`wechat-oa` 访客路）
  ⇒ 按 §0.3「前端式编排要收敛」**退役，不迁**
- **`orderHistory.vue`**：其 composable 混着接龙表（`group_buying_*`）⇒ 与接龙同批留二期

## 3. 管理端重写、数据迁移、分期

### 3.1 console 管理端（wuji-1 售后部分 → React + antd）

**交付形态 = 1 个 console 条目 + 模块内 tabs**（2026-09-16 设计收口，issue #79）。

`console-menu.ts` 里模块条目在菜单中是**平铺**的（只有平台的「管理」组有 `children`），
而 manifest 的 `frontend.console` 是**扁平数组、协议不支持嵌套**。⇒ 声明**一个**条目
（`/console/aftersales`），页内用**真子路由**切 5 个页签——可深链、浏览器后退可用。
**不动协议。**

| 页签 | 端点 | **砍掉**（无端点支撑） |
|---|---|---|
| 工单 | `GET /tickets`（状态/品牌/五个搜索项/处理时间范围 + `page/size` + **有 `total`**）· `GET /tickets/counts` · `GET /tickets/:id` · `POST /tickets/:id/quote` · `POST /tickets/:id/process` · `GET /tickets/export` · `GET /tickets/export-manifest` · `POST /tickets/batch-delete`（**2026-11-26 补**：品牌筛选、状态计数、金额预览、导出、批量删除全部有端点支撑，不再是「砍掉」项） | —— |
| 规则 | `GET/POST /rules` · `PUT/DELETE /rules/:id` | ——（端点完整） |
| 员工 | `GET/POST /employees` · `POST /employees/:id/approve` | 导入、导出 |
| 商品 | `GET /products`（**有 `total`**，可真分页） | 写操作（只读起步） |
| 门店 | `GET /stores` | 写操作（只读起步） |

**已知边界**：`GET /rules` / `GET /employees` / `GET /stores` **不回 `total`**（即 §5 登记的
**M-T8-3**，归 M2b）⇒ 这三页**只能单页展示**，UI 上要如实、**不摆一个假的页码**。

> **拍板记录（2026-09-22）**：**M-T8-3 移出 M2b**，拆为独立 issue **#155**（API 扩面
> 非数据迁移，与 M2b 择窗口迁移不同轴）。上文「归 M2b」为悬空指针，**订正为归 #155**。
>
> **落地注记（2026-09-22，#155）**：三端点已补 `total` 并与 `/products` **同形**
> （`{items,total,page,size}`，`page`/`size` 走同一份 `parsePageParam`；
> `MAX_RULES`/`MAX_EMPLOYEES`/`MAX_STORES` 硬上界退役，由 `MAX_PAGE_SIZE` 接管）。
> **console 三页的分页重构不在 #155** ⇒ 上文「只能单页展示」降级为 console 侧临时现状
> （不摆假页码的纪律不变），待分页重构落地后销记。

**处理弹窗的金额**（2026-11-26 改写）：新增 `POST /tickets/:id/quote` 做**金额预览**（只算不写），
与 `POST /tickets/:id/process` 共用 `resolveProcess` ⇒ 预览值与落库值必然一致。
`ratio` 路选/填比例后显示「预计赔付」，`fixed` 路的上限来自预览返回的报损金额（毛额）。
**前端仍然不引入第二份金额公式**（两份实现必然漂移）——预览失败时只显示错误，提交仍由
服务端重算，服务端是唯一真相。故障分支各有明确文案，其中 `409 ALREADY_PROCESSED`
表示已被他人处理 ⇒ 提示并刷新列表。**已处理/已驳回是终态**，不提供「再处理」入口
（与无极的「可覆盖处理」有意不同；要改只能删了重提）。

**落点与纪律**（照 demo 范式 `modules/demo/console/`）：`modules/aftersales/console/`，
入口 `index.tsx` 默认导出组件；HTTP **只走 `platformFetch`**、权限读 Outlet 注入 scopes、
**零反向依赖 `apps/web`**（`lint-architecture` 的 B1 兜底）。源侧 30 个 composable 的业务逻辑
**不搬运**——按 §0.3「迁移即重构」，绝大多数已由 M2a 收敛成服务端单端点。

**M3b-1 的追加（2026-09-16）**：M3a 的员工页**加一个「申请审批」页签**（`/console/aftersales/approvals`），
审批 §2.5 的 `employee_approval` 申请。**现有那三个页签行为不变**（`POST /employees/:id/approve`
保持原语义）——**加而不改**。

**共享响应类型**：新增 `modules/aftersales/api-types.ts`，服务端路由与 console **两侧共用**
⇒ 前端测试替身**天然钉在真类型上**、不会漂（AGENTS.md #11「测试替身必须收严到真机形状」）。
**不改任何接口行为。**

### 3.2 移动端 userApp（M3b-2，2026-09-16 收口）

**整包搬 + 自造 Vite 壳 + 三 shim**。与 §3.1 的 console（React **重写**）刻意不同：移动端**保留
Vue 3.5 + TDesign 1.9 + Tailwind 的原始代码**（spec §0.2 的选择），shim 只做「旧调用面 → 域 API」。

#### 落点与构建

`modules/aftersales/mobile/`；manifest 加：

```yaml
frontend:
  userApp: { mount: /app/aftersales, dist: ./mobile/dist }
```

**构建自动接上**：`deploy/Dockerfile.server` 走 `pnpm install --frozen-lockfile && pnpm -r --if-present build`
⇒ mobile 作为 workspace 包、带自己的 build 脚本即可在镜像里构建。

⚠️ **一个必须配机检的静默陷阱**：`loader.ts` 的 `mount()` 里 `if (!existsSync(dist)) continue` ——
**构建没跑（或路径写错）⇒ userApp 静态静默不挂载、不报错**，表现为「API 照常、移动端页面 404」。
⇒ **`smoke-load` 必须断言该挂载点的路由回 SPA 壳而不是 404**（这条是同一条纪律：静默跳过 = 绿）。

#### 壳与宿主的四个集成点（2026-09-16 计划期**实读代码**发现，设计稿原缺）

写计划时逐条对过 `loader.ts` / `app.ts` / `pnpm-workspace.yaml` / `ci.yml`，**四条都是必然推论**，
不补任何一条移动端都跑不起来：

| # | 事实（实读） | 后果 / 处置 |
|---|---|---|
| **I1** | `loader.ts` 给 userApp 只挂了 `serveStatic`，**没有 SPA 兜底**；而 `app.ts:328` 的 `app.get('*')` 会把一切非 `/api` GET 兜成 **web（console）的** `index.html` | 深链/刷新 `/app/aftersales/<route>` ⇒ **打开的是 React 控制台壳**。⇒ loader 在 serveStatic 之后补**挂载点作用域**的 `app.get(mountPath)` + `app.get(mountPath + '/*')` 回 `dist/index.html`（注册在 loader §⑨，天然早于 app.ts §⑩ 的全局兜底）。**两侧都要断言**：`/app/aftersales/`（入口）与 `/app/aftersales/<深链>`（刷新） |
| **I2** | 源码页用**站点绝对** `/assets/*`；`apps/web` 的 vite 产物**也**在 `/assets/*`（`app.ts:321` 的 `app.use('*', serveStatic({root: webDistDir}))`） | 不设 `base` ⇒ 移动端 index.html 引的 `/assets/x.js` 会命中 **console 的**同路径文件 ⇒ 加载错包 / 白屏。⇒ mobile 的 vite 设 **`base: '/app/aftersales/'`**，产物引用成 `/app/aftersales/assets/*`，由挂载点的 `serveStatic`（`rewriteRequestPath` 剥前缀）命中 |
| **I3** | `pnpm-workspace.yaml` 是 `packages: ['apps/*','packages/*','modules/*']` —— **`modules/*` 只匹配直接子目录**，`modules/aftersales/mobile` 不在其中 | 不补 glob ⇒ mobile **不是 workspace 包** ⇒ `pnpm -r --if-present build` 跳过它 ⇒ 镜像里没有 `mobile/dist` ⇒ **正好踩上面那个静默陷阱**（API 照常、移动端 404，且不报错）。⇒ 加 `'modules/*/*'`（无 `package.json` 的子目录如 `console/` `routes/` 会被 pnpm 自动忽略） |
| **I4** | `ci.yml` 的 `smoke` job 只跑 `pnpm --filter @platform/web build` | 冒烟断言 SPA 壳时**没有产物可断** ⇒ 断言形同虚设。⇒ smoke job 补 `pnpm --filter <mobile 包名> build` |

> **I3 值得单记**：它是「静默失败」这条纪律的**第三次**同形复现（前两次：`existsSync(dist)` 跳过、
> 桶文件 interface 导出）。三者的共同形状是**缺一份东西不报错、只是行为悄悄退化** ——
> 所以 I1/I3 都要**配机检**（I1 由 smoke 两条断言盖住，I3 由「smoke 跑得过」本身盖住：
> 没构建就没产物，I1 的断言必红）。

#### 三个 shim（**按保留页收窄**，不造通用网关）

spec §0.2 **明确否决过通用数据网关**（表级粗粒度权限违背「声明即授权」的细粒度哲学）⇒
shim 只提供**保留页真正调到的**东西：

| 包 | shim 内容 |
|---|---|
| `@wujibase/wuji-data` | 只导出用到的表对象（`after_sales_work_order` / `employee_info` / `employee_info_approve` / `store_info` / `product_archive`），每个**只实现被调到的方法**，映射到具体域端点 |
| `@wujibase/wuji` | `getCurrentUser()`（访客 session）、`Message` / `Confirm`（TDesign 的对应物） |
| `@wujibase/wuji-upload` | `uploadImage` / `uploadFile` → **预签名直传**（`POST /guest/attachments` 拿 URL，再 PUT 到 ZOS） |

**上表是「实读源侧调用链后」的清单，与本节初稿差三个符号**（2026-09-16 计划期发现）：

- **`wechat_openid` 不导出**（初稿列了它）：它是**前端微信 OAuth** 的 token 缓存表，而那条路由
  已由 M1 宿主路取代 ⇒ **退役**，shim 里没有映射对象（**调用点也要摘**，见下条）。
- **`getCurrentUser()` 也不导出**（初稿列了它）：它在源侧的**全部**消费点都在
  `useAfterSalesData.loadUserStores()` 里（`currentUser.userId` / `.name`），而该函数对保留页
  是死码（见下条）⇒ **裁掉后无任何调用点**。而实现它还得新开一个「访客 whoami」端点
  （访客身份是 HttpOnly cookie 里的 openid，前端读不到）——**为死码开端点不划算**，
  故按本节自己的原则「只提供保留页真正调到的」不导出。将来真需要时再补。
- **`users` / `outbound_detail` 不导出**（初稿没列、但**源侧在调用图里**）：
  两个都出现在 `useAfterSalesData.ts` —— `users` 只在 `loadUserStores()` 里（该函数**不在保留页的
  解构清单里**，对保留图是死码）；`outbound_detail` 在 `loadOrders()`（= 订单选择，**本节已定不做**）。
  ⇒ 实施时**把这两个函数连同 import 一起裁掉**，shim 才收得进 5 个表对象。

#### 补一个访客面端点：`GET /guest/stores`（M3b-2 的探查发现）

**两个保留页都要门店数据**（实读源侧调用链）：

| 页面 | 用法 |
|---|---|
| 登记页（`useStoreEmployeeApproval`） | `store_info.query({filter, sort})` ⇒ **全量门店的搜索**（加盟商从里面**挑**自己属于哪些门店） |
| 提交页（`useAfterSalesData`） | `store_info.query({filter:{id__eq …}})` ⇒ 按 id 查**已登记门店的明细**（要显示**名字**） |

而访客面**没有门店端点**（`GET /stores` 是 `aftersales:manage`）；`GET /guest/me/registration`
只回 `storeIds`、**不含名字** ⇒ 提交页的展示也不够。

⇒ 新增 **`GET /guest/stores`**（搜索 + 分页，与 `/guest/products` 同构，同样因「一条声明一个 scope」
必须与 `GET /stores` 分面）；`me/registration` 保持只回 id、**不扩**（门店明细统一走这个端点）。

**参数面**（计划期实读两处调用后定）：`q`（名称模糊搜索）+ `ids`（逗号分隔的门店 id 列表）
+ `page`/`size`。**`ids` 不是可有可无的**——提交页的口径是「选**我登记的**门店」：
id 来自 `GET /guest/me/registration`，而**名字**只能从这里取，所以必须有「按 id 批量取」这一路。
（源侧那半边靠 `OR: [{id__eq}, …]` 拼 filter，正是因为源数据源**没有 `id__in`**——
另一页 `useStoreEmployeeApproval` 更退化成 `storeIds.map(id => query({id__eq}))` 的 N 次并发请求。
平台侧直接给 `ids`，两条调用都收得干净。）

#### 移动端不为档案做专属 UI（2026-09-16 用户裁定）

提交页原有一张「商品信息」卡（源 `:104-135`，`v-if="selectedOrder"`：单据号/配送单位/基本数量/
基本单价/批次/订货时间），数据源**全是订单字段**。订单面在域侧本就不做（§2.5 不收 `relatedOrder`）
⇒ 该卡随 `currentOrder` 一起删除，**不**改由 `selectedProduct` 重建。

**理由（用户原话）**：「我后面做其他应用的时候接入商品档案，到时候引用」。

⇒ 商品/门店档案是**可复用的档案层**（§1.2 的「可搬迁」纪律已为它留了通用资源名），
**后续应用接入时引用**。因此：
- 本期**不**为档案做**消费者专属**的展示形态（造了就是把档案绑死在售后这一个消费者上）；
- `GET /guest/products` / `GET /stores` 等档案端点保持**通用形状**（`StoreItem` / `ProductItem`），
  不因售后页的展示需要而加字段；
- 另一张「预计报损金额」卡（源 `:333-340`，`currentOrder.basic_unit_price × damage_quantity`）
  一并删除——那是**前端算金额**，§0.3 明列要消灭的模式（M3a 对处理弹窗已有同类裁定）。

> 落在产物上：`afterSalesWorkOrderSubmit.vue` 里 **`currentOrder` / `selectedOrder` / `预计报损`
> / `商品信息` / `loadOrders` / `orderList` 均为 0 处**（Wave 5 已机检）。

#### 页面（两页 + 小路由）

- **`afterSalesWorkOrderSubmit`**：闸门（`GET /guest/me/registration`，未登记 ⇒ 引导去登记页）
  → 选门店（**来自我的登记**，不是全量门店）/ 商品（`GET /guest/products`）
  → 传图（预签名直传）→ 提交（`POST /guest/tickets`）
- **`storeEmployeeApproval`**：登记/变更表单 → `POST /guest/employee-approvals`
  （**只提交目标值**；差异由服务端算，见 §2.5 纪律②）

**两页的移植程度不同**（2026-09-16 计划期实读源侧调用链后确认，别按「都差不多」估工）：

- **登记页 ≈ 直搬**：它的调用面（`store_info.query` 搜门店 / `employee_info.query` 读自己 /
  `employee_info_approve.query|create`）**逐条都能落到域端点**上，字段名做一层映射即可。
- **提交页 = 改造**（**不是直搬**）：源侧它是**订单驱动**——`useAfterSalesData.loadOrders()`
  拿 `outbound_detail`（出库单）的行，页面的 `selectedOrder` 供出 `basic_unit` /
  `basic_quantity` / `basic_unit_price` / `batch` / `sale_time`，`useWorkOrderSubmit` 再由这些算
  `damage_amount` 并拼出 **23 键**的 payload。而域侧 `POST /guest/tickets` 的 `SubmitBody` 只有
  **5 键**（`clientRequestId` / `productId` / `storeId` / `damageQuantity` / `remark` / `attachmentIds`），
  且**本就决定不收 `relatedOrder`**（§2.5）。⇒ 提交页必须：**订单选择整块换成商品选择**、
  报损数量上界改取**商品的 `basicQuantity`**、金额/单价等由服务端快照（§2.2 ②）**前端不再算**、
  `generateOrderNumber()`（走 `.count()` 按前缀数单）**整块删掉**——工单号由服务端 `code` 生成
  （`AS-00000001`，§2.2 ③）。
- **两页都要摘掉页内的前端微信 OAuth 块**（不只 `wechatOpenidVerify.vue` 那个页面）：
  实读见两页各自有 `wechat_openid.request({code})` + `localStorage['wechat_openid']` +
  `window.w.global.appid` + 手拼的 `open.weixin.qq.com` 授权 URL。**身份一律改为 session 给**
  （`getCurrentUser()`），这些块连 `localStorage` 读取一并删除——留着就是**第二份身份来源**，
  与 §0.3「前端式编排要收敛」直接冲突。

#### `clientRequestId`（M2a 遗留的未知量，本期定死）

它既是**幂等键**（§2.2），又是附件 object key 里的 `{ticket_ref}`（§2.3）。三条要求：

1. **同一笔提交重试 ⇒ 同键**（否则幂等失效，重试会重复建单）
2. **跨刷新 ⇒ 同键**（否则刷新后换新键 ⇒ **之前传的附件认领不回来** ⇒ 孤儿，见 §5 #12）
3. **提交成功后 ⇒ 必须轮换**（否则同一会话提交第二笔时被幂等判重，**服务端静默返回第一笔**，
   而前端显示「提交成功」——用户以为提交了新工单，落库的却是旧的那笔）

⇒ 实现：`crypto.randomUUID()` + 存 **sessionStorage**（满足 2）+ **提交成功后清除**（满足 3）。

#### 未登录（入口即授权 + 回跳兜底，2026-09-16 / 2026-10-10 用户裁定）

**入口即授权（2026-10-10 裁定，真机试点后）**：公众号**菜单 URL 直接指向**
`/api/platform/auth/wechat-oa/silent?next=/app/aftersales/` —— **进来先有 session**，SPA 只载一次。

首访链路因此从「SPA 载入 → 业务打回来 401 → 前端跳 `/silent?next=` → 微信 → 回 next →
**SPA 第二次载入**」变成「`/silent` → 微信 → 回 next → SPA **唯一一次**载入」：原来那第一遍整包
JS（约 1.26 MB）下载 + 解析**白跑**，这是「太慢」的**主项**（秒级）。

⇒ 宿主侧配套（issue #560）：`GET /silent` 的语义由「跳微信」扩为「**确保有会话**」——

- **已有有效会话 ⇒ 直接 302 `next`**：不碰微信、不看 UA、不种 `wechat_oa_state`（省掉一次微信往返）；
- **无会话 ⇒ 现行行为一字不变**（微信内 UA + 已配公众号 → 静默授权；否则 → `/login`）。

HttpOnly 的 `platform_session` **就是**那份「本地缓存」——**不把凭据搬进 `localStorage` /
`sessionStorage`**（那是白送的 XSS 面）。注意 `snsapi_base` 本就**没有用户可见的授权步骤**，
短路省下的只是微信往返。

⚠️ **量级别倒过来看**：慢的主项是**首屏白跑一遍**（入口序，秒级），会话短路是次项（百毫秒级）。
两者都要，但别拿短路去解释「太慢」。

**兜底：SPA 内 401 仍补回跳（2026-09-16 裁定）**——cookie 丢失 / 会话过期时链路仍要闭环：

访客 session 缺失（401）⇒ 跳宿主的 `/api/platform/auth/wechat-oa/silent?next=<当前路径>`。

⚠️ **不补回跳这条链是断的**（计划期实读 `auth-wechat-oa.ts` 发现）：现行 `/silent` **不收任何
回跳参数**，`/callback` 恒 `c.redirect('/')` ⇒ 登录成功后用户落在 **console 首页**、**回不到移动端页**，
而此刻 session 已建——用户只能再点一次公众号菜单才进得来。**「能进」靠的是运气（菜单重进），
不是链路闭环**，试点现场必现。

⇒ M3b-2 里**补宿主侧回跳**（本仓第一次动这条路由，故写全）：

- `/silent?next=<path>`：把 `next` 与 state **一同**存进既有的 `wechat_oa_state` cookie
  （不新开 cookie——一个 state 一个 nonce，TTL 300s 报文不变）；
- `/callback`：取回 `next` 后**必须校验为同源相对路径**（以单个 `/` 开头、不以 `//` 开头、
  不含 `\`）才 302 过去，否则**回落 `/`** —— 这是**开放重定向**，`next` 完全由 URL 控制，
  不校验就是一个能把用户送去任意站点的洞；
- 回归测试钉两条：**外部 URL（`https://evil.test`、`//evil.test`）⇒ 落 `/`**；
  合法相对路径（`/app/aftersales/register`）⇒ 302 到它。

#### 明确不做（各有归属）

- **接龙页**（`groupBuyingOrder` / `groupBuyingOrderHistory`）：二期
- **`wechatOpenidVerify.vue`**：它在**前端做微信 OAuth2**，而 M1 已在**宿主**做掉（`wechat-oa`）
  ⇒ 按 §0.3「前端式编排要收敛」**退役，不迁**
- **`orderHistory.vue`**：其 composable 混着接龙表（`group_buying_*`）⇒ 与接龙同批留二期
- **订单选择**：`SubmitBody` 不收 `relatedOrder`（§2.5）⇒ 移动端不选订单；订单档案归 M2b

### 3.3 数据迁移（全量）

**通道已真机实测打通（2026-09-15，原「第一未知数」销账）**：无极托管库提供**只读 HTTP API**，
**不需要直连 DB、不需要导出文件**。以下口径全部来自实测，勿凭猜写迁移脚本：

```
GET https://data.wujisite.com/api/private/object
    ?appid=<app>&schemaid=<表名>&schemakey=<表级键>
分页  page（1 起）+ size（上限 15000）   ← limit/skip/offset/pagesize 等全部【静默忽略】（写错不报错）
计数  count=<任意值> → {"data":{"total":N}}
返回  {"data":[ …行字段平铺… ],"code":200,"version":-1}
```

- `schemaid` + `schemakey` 是**严格双因子**：错一即 `403 forbidden`；裸 `appid` 拿不到表清单
  （不可枚举，这是好事）。
- **键在哪、怎么取**：wuji 后台「数据源管理」逐表可见。M2 开工时落 **openship env isSecret**，
  **绝不进仓库/文档/提交信息**（本节只写表名，不写键值）。

**源表清单（14 张，行数为实测）**：

| 域 | 源表（`schemaid`） | 行数 | 去向 |
|---|---|---|---|
| 售后 | `after_sales_work_order` | 25,661 | M2 → `ticket` |
| 售后 | `after_sales_rule` | 12 | M2 → `ticket_rule` |
| 主数据 | `store_info` | 322 | M2 → `store` |
| 主数据 | `region_info` | 13 | M2 → `region` |
| 主数据 | `employee_info` | 591 | M2 → `employee`（`openId` = 移动端身份锚） |
| 主数据 | `employee_info_approve` | 214 | M2 → 员工审批态 |
| 主数据 | `product_archive` | 13,767 | M2 → `product` |
| 接龙·档案 | `group_buying_order` / `group_buying_order_item` | 32,040 / 59,786 | **只读档案表**（§2.1），无业务 API |
| 接龙·二期 | `group_buying_batch` / `group_buying_product` / `group_buying_cart` / `Ordering_rules` | 570 / 6,421 / 4,093 / 8 | 二期另行立项 |
| 接龙·二期 | `outbound_detail` | **309,485** | 二期 |
| — | `wechat_openid` | 未取 | **不迁**：wuji 内部 token 缓存，平台无消费者 |

⇒ 售后 M2 实搬量 ≈ **13.2 万行**（工单 25,661 仅 2 页），规模可控。

**源表「不合理」实证 —— 本节是「参考不照搬」的证据清单，目标表按 §2.1 重新设计、不照抄**：

| 现象 | 实测实例 | 迁移约束 |
|---|---|---|
| 同字段类型漂移 | `damage_amount:int/num`、`after_sales_rate:int/num` | schemaless；目标表必须定死类型 |
| 外键类型不匹配 | `group_buying_order.batch_id:str` → `group_buying_batch.batch_id:int` | 静默 join 失败的源头，引用关系逐对核 |
| **同一概念两种拼写** | `employee_info.openId` vs `employee_info_approve.openid` | **join 前必须归一**，否则员工审批态挂不上——而它是移动端身份锚 |
| 主键类型不统一 | `_id`：`employee_info:str` / `employee_info_approve:int` | 同上 |
| 时间字段五套并存 | `create_time` / `created_at` / `_ctime` / `ctime` / `timestamp_with_watermark` | `employee_info_approve` **同表内** `ctime`+`_ctime` 双套 |
| 嵌套突破扁平 | `employee_info_approve.approveinfo:obj` | 全区唯一嵌套字段，需展平 |
| 数组/字符串混用 | `after_sales_work_order.damage_images:arr/str` | 附件字段先归一再搬 |
| 字段名说谎 | `group_buying_batch.title:date`（叫 title 存日期） | 不照搬字段名 |
| 软删语义不统一 | 仅 `group_buying_batch` 有 `is_deleted` | 删除语义逐表问清 |
| **同名字段注释与值不符** | `after_sales_rule.refund_ratio` 注释写「比例(%)」，实存**小数** | 目标列 `numeric(6,4)`；实证见 §2.4 |
| **同概念多份声明互相打架** | `AfterSalesStatus`：`enumConstants` 3 态 vs `afterSalesWorkOrder.ts` 4 态（`processing` 全仓零写入）；`AfterSalesType` 两处语义不同（业务类型 vs 金额类型） | 目标枚举以 `enumConstants` 为准，见 §2.4 |
| **审批状态三套词表** | `store.ts`/`registerRequest.ts` 用 `pending\|approved\|rejected`，`employeeInfo.ts` 用 `待审批\|通过\|驳回` | 迁移前归一，见 §5 #9 |
| **金额单位未标** | `total_amount:int`、`price:int`（分？元？） | **工单域已由源码实证为元**（§2.4）；**接龙域仍待 M2b 动数据前落实**（§5 #7） |
| 字段与表名撞车 | `employee_info.store_info`（字段）vs `store_info`（表） | 目标表消歧 |

- 映射清洗：老数据二义（`product_name`/`store_selection` 存 ID 或名称）**迁移时一次洗清**，不带兼容层。
- `employee_info.openId` 全量带过来；订单档案表随迁（工单关联展示）。

**活库一致性 — 已定（2026-09-15，用户拍板）：① 一次性快照 + 空闲窗口。** 源库仍在写入
（实测最新 `_mtime` = 2026-09-12），工单表 25,661 行仍在涨。选定做法是**数据迁移整体后置**：
不与代码开发同期，择一个业务空闲窗口**一次性全量拉取入库**。

⇒ **M2 拆两段**（这是本次决定的直接后果）：
- **M2a 代码**：域 API + 建表 + ZOS 存储。**不依赖源数据**，即刻开工。
- **M2b 数据**：全量拉取 → 清洗 → 入库 → 对账。**择窗口单独跑，另出计划**；执行时以「拉取
  开始时 / 结束后各取一次最大 `_mtime`，加窗口内行数与金额汇总」为对账基线（§3.4）。

② `_mtime` 增量对账**不选**——它买的「源库不停写也能持续同步」在本项目没有需求方，代价却是
长期维护一套对账机制；`_mtime` 降级为 M2b 的**窗口内快照口径**，够用。

### 3.4 分期与验收

| 期 | 内容 |
|---|---|
| M1 底座三件 | userApp 静态托管 + 停用闸门补缺；auth-core 公众号 OAuth 路 + 租户行公众号配置（**启用判定 = 配置存在，非 `login_methods` 新值**——见 §1.3，此行旧措辞已订正） |
| **M2a 模块后端（代码）** | 域 API + 迁移建表 + ZOS 存储——**不依赖源数据，先做**（ZOS 凭证落地形态为**进程 env**，**仅单租户部署成立**，见 §2.3 的两阶段裁定） |
| **M2b 数据迁移（择窗口）** | 全量拉取 → 清洗 → 入库 → 计数/金额对账（一次性，另出计划） |
| **M3a console 管理端** | 5 页收进 **1 个 console 条目 + 模块内 tabs**（§3.1）。**纯前端**：调 M2a 已上线的端点，**不扩后端** |
| **M3b-1 员工登记与审批（后端扩面）** | 新表 `employee_approval` + `employee_store`、5 个端点（§2.5）、manifest 声明、console「申请审批」页签。**先做**——移动端的 shim 形状由它决定 |
| **M3b-2 移动端 userApp** | wuji-2 整包（Vue 3.5 + TDesign + Tailwind）+ **自造 Vite 壳** + 三 shim + 两页（提交 / 登记）；`clientRequestId` 三条语义本期定死（§3.2）。**本期不是纯模块内**——计划期实读后确认还含四处**宿主/构建面**改动：① 补 `GET /guest/stores`（两页都要门店数据）；② `loader.ts` 补挂载点 SPA 兜底（I1）；③ `vite base` + workspace glob + CI smoke 构建（I2–I4）；④ `/silent?next=` 回跳 + 开放重定向防护（未登录节）。**依赖 M3b-1 的端点**（已就绪） |
| **M3c 每租户可配 ZOS** | 凭证落租户行 + `platform.tenant` 加列 + 配置 UI + **模块接入协议扩展**（§2.3）+ **附件行加 `storage_ref`**（§2.3，2026-09-16 裁定①，含模块侧写入路径）；**协议文档先行**（`architecture.md` + `module-protocol.md`，已落）。**不在试点关键路径上**（单租户形态下 env 成立），故排在 M3a/M3b-1/M3b-2 之后 |

**总验收绑定 spec-3 试点**：客户机六步交付；单租户 e2e（公众号登录 → 提交工单含 ZOS 直传
视频 → console 处理按规则算金额 → 状态流转）；多租户 org 隔离测试；停用闸门 404 同形；
迁移核对（计数/金额汇总比对）；**M1c 两笔债顺带销账**。

## 4. 落地物清单

| # | 物 | 性质 |
|---|---|---|
| 1 | 本 spec | 文档 |
| 2 | `modules/aftersales`（manifest/迁移/index/console/mobile/storage） | 代码 |
| 3 | auth-core 公众号 OAuth + 租户行公众号配置 + `wechat-oa` 登录路 | 代码 |
| 4 | userApp 静态托管 + 停用闸门（loader/module-protocol 回写） | 代码+文档 |
| 5 | `.env.example` 增键（B9）：**只有 ZOS**（公众号**不需要 env 键**——凭证在租户行 `wechat_oa_app_id/secret`，见 §1.3；此处旧措辞「公众号 + ZOS」已订正）。**注（2026-09-16）**：ZOS 这五个 env 键在 M3c 收口后**仍保留**，但降级为**平台默认/兜底**（租户可在租户行覆盖，见 §2.3） | 代码 |
| 6 | 数据迁移脚本（导出→清洗→导入，幂等） | 代码 |
| 7 | `architecture.md` 组件表加行、module-protocol userApp 节更新；**并（M3c）为「每租户配置注入」补 `ModuleContext` 契约**（§2.3，协议文档须先于代码落地） | 文档 |

## 5. 已知边界

1. **活库一致性：M2b 已被 2026-11-23 人裁取代（冷启动）**——原定「空闲窗口一次性全量迁移」
   （§3.3，2026-09-15 拍板）不再执行：
   - **历史工单 + 历史附件不迁**（新单号从 `AS-00000001` 起）；**员工花名册 + 售后规则批量导入**；
   - 回迁通路保留（#151 挂起不关闭），重开条件与「越晚越痛」三条见
     `deploy/aftersales-onboarding.md` §7；
   - 导入执行与前置（真样本钉 KEYS、门店编码映射约束）见同文 §1。
   **M2a 不依赖源数据，即刻可开工**这半句仍成立；M2b 的排期约束（原依赖窗口）就此解除。
2. **cron 不碰**：售后域不需要定时任务；接龙自动失效属二期，届时再解决平台定时机制。
3. **接龙（groupbuying）二期**：购物车并发/库存锁/自动失效/live 表另起；主数据届时评估抽取。
4. 历史附件依赖无极 COS 账号保活（或客户接受不可看）。
5. 天翼 ZOS 端点写法坑（endpoint 不带 `https://`、path-style）带进实现注意——WeKnora 两条
   条目为证。
6. 第一个真模块落地后，触发 spec-1 留的「评估租户隔离 CI 门禁升级」。
7. **源库金额单位：工单域已证，接龙域仍开**（§3.3 实证表 + §2.4）——
   ① **工单域 = 元带分精度**（源码实证：`basic_unit_price` 是 `number`、公式末尾按分四舍五入）
   ⇒ M2b 换算 ×100，已可写；
   ② **接龙域未定**（`group_buying_order.total_amount:int` / `price:int`，是分是元未标），
   **M2b 动这半边数据前必须落实**——优先用数据自证（拉样看量级：接龙客单价若为几十元级，
   则 `5000` 是分、`50` 是元；再看有无非整百值），证不出来再问客户。
   内部表示一律整数分（§2.1），故 M2a 不受影响；**接龙域不许按猜测写转换**。
8. `wechat_openid`（wuji 内部 token 缓存）确认**不迁**——平台无消费者，只记录不搬运。
9. **审批状态词表需归一**（§3.3 实证表）：源侧三套并存——`store.ts` / `registerRequest.ts` 用
   `pending|approved|rejected`，`employeeInfo.ts` 用中文 `待审批|通过|驳回`。目标表**定死一套
   英文枚举**，中文是**展示层**的事；归一在 M2a 建表时定死类型、M2b 迁移时做映射。
10. **ZOS 凭证在多租户下是进程级共享**（2026-09-16 用户提出、当场裁定方向 C）：
    M2a 落地的 env 形态**只对单租户部署成立**；多租户共用一个桶 + 一套 AK/SK
    ⇒ 无 BYO、单密钥爆炸半径、成本不可归集（**隔离本身不破**）。**收口排在 M3**，
    见 §2.3 的两阶段裁定与前置（模块接入协议须先扩展）。
11. **`sanitizeOrgSegment` 的命名空间碰撞**（2026-09-16 实读代码发现，**登记未裁定**）：
    它把非 `[A-Za-z0-9._-]` 一律替换为 `_` ⇒ **两个不同的 org 可能落进同一 key 前缀**
    （`a/b` 与 `a_b` 都变 `a_b`）。**读隔离不受影响**（授权判定走 DB 的 `where org = $1`，
    不靠 key），但**对象命名空间会串**——若将来做「按前缀清理 / 按前缀计费 / 按前缀生命周期」，
    这里就是一个雷。收口方式待定（如 org 段改用可逆编码或加哈希短后缀）。
13. **M3b-2 的端到端本地验不了**（2026-09-16 用户裁定「留到试点」）：
    `MockCasdoor` 只做 Casdoor、**不做公众号 OAuth** ⇒ 本地拿不到**访客 session**，
    因此「真壳 + 真访客」这一层**只能在试点客户机上验**。本地验到 **shim 单测 + 组件测试**。
    ⚠️ 这条写下来的目的：**别把「本地全绿」读成「端到端验过」**——两者差的正是最不确定的那一段。

12. **孤儿附件没有 GC**（2026-09-16 T10 上线后验证实测，**M2b 收口**）：
    预签名发生在工单落库**之前**，行先以 `ticket_id is null` 落在 `client_request_id` 上（§2.3）。
    访客若**传了图但没提交工单**（或提交失败后放弃），那一行与**桶里的对象**都会**永久留存**。
    实测（2026-09-16，对已上线的生产实例）：模块内**没有任何删除路径**
    （`grep` 无 `DeleteObject` / 无 lifecycle / 无清扫器），而全仓唯一的 `ticket_id is null`
    出现在**认领谓词**里（`routes/ticket-guest.ts:165`，是消费路径，不是清扫器）
    ⇒ **库侧与桶侧都没有 GC**。生产库当前 `ticket_attachment` 为 **0 行**
    （尚无租户启用，属干净基线，非「已清理」）。
    ⇒ **M2b 需给出清理设计**：按「未认领且超过 N 天」同时清 DB 行与对象。
    数据上可行——`001_init.sql` 已有 `object_key` / `created_at` 与 `(org, ticket_id)` 索引；
    注意**对象 key 里不含工单信息**，只能由行的 `object_key` 反查。
    **拍板记录（2026-09-22）·GC 触发机制**：**openship job 定时打 manage 面端点**——端点需
    **manifest 声明 + 门卫双核对**（装载期双向核对）；N 天值 / 软删宽限 / dry-run 留给实施计划定。

## 6. 关联

- 源分析：pi 会话 `~/.pi/agent/sessions/--…-售后-接龙系统迁移--/2026-08-30T09-17-13…jsonl`
  （本文 §0.1 为其自足摘要）；源码 `~/Documents/mytechcode/wuji-1`、`wuji-2`。
- spec-1（个性化分级/租户隔离）、spec-3（私有化交付 runbook——总验收绑定其试点）。
- WeKnora：天翼 ZOS S3 兼容实测条目（5ce608d1 / eecc0a6f）。
- module-protocol.md（userApp 闸门缺口、租户数据隔离约定）。

## 7. 修订记录

- 2026-12-17（**员工档案：后台编辑/删除 + 移动端「我的信息」入口**，#3272，用户批准）：
  ① **§2.2 端点面扩**——管理面补 `PUT /employees/:id`；`aftersales:delete` 增承载
  `DELETE /employees/:id`（同一档高危写，显示名改「售后删除」）；② **§2.5 补一小节**——
  管理端直接编辑/删除：直接生效 + 审计、门店链同事务重建；顺带修「新建员工」不落 `employee_store`。
  正典：`docs/superpowers/specs/2026-12-17-aftersales-employee-admin-edit-and-mobile-entry-design.md`。

- 2026-11-26（**工单页对齐无极：筛选/计数/金额预览/导出/批量删除**，用户逐项拍板）：
  ① **§2.1 补落地注记**——`damage_quantity` → `numeric(12,2)`；`basic_quantity` →
  `numeric(14,6)` 且**建单时冻结所选结算行数量**；新增 `opinion`、`watermark_at`；
  ② **§2.2 端点面扩**——管理面补 `GET /tickets/counts`、`POST /tickets/:id/quote`、
  `GET /tickets/export`、`GET /tickets/export-manifest`；新权限码 `aftersales:delete`
  承载 `POST /tickets/batch-delete`（默认无人持有、不限状态）；
  ③ **§2.4 补**——公式不变，`basic_quantity` 的来源与存量语义；处理动作补 `opinion`
  （≤500 字、不再覆盖 `remark`）与 `watermark_at`（必填）；金额预览与处理共用 `resolveProcess`；
  ④ **§3.1 改写**——「批量删除/导出/品牌筛选/状态计数」从「砍掉」改为「有端点支撑」；
  「处理弹窗不显示预估金额」整段改为「预览端点 + 前端仍无公式」；已处理单为终态、不可重处理。
  **本轮只改文档，代码与迁移未动**。正典：
  `docs/superpowers/specs/2026-11-26-ticket-console-wuji-alignment-design.md`。

- 2026-10-10（**入口即授权：`/silent` 语义扩为「确保有会话」**，issue #560，真机试点后用户裁定）：
  首访移动端的「慢」拆开后主项是**首屏白跑一遍**——现行链路要 SPA 载两次（第一次纯为撞 401）。
  裁定：① **公众号菜单 URL 直指 `/silent?next=/app/aftersales/`**（配置面，零代码），进来先有
  session；② **宿主 `GET /silent` 补会话短路**——已有有效会话即 302 `next`，不碰微信/不看 UA/
  不种 state；无会话则与改动前逐字同形；③ SPA 内 401 → `/silent?next=` **降级为兜底**（不再是
  唯一入口）。**明确不做**：把凭据搬进 `localStorage`（`snsapi_base` 无用户可见授权步骤可省，
  搬了只是白送 XSS 面）。§3.2「未登录」节整节重写为「入口即授权 + 回跳兜底」。
  另**记一条边界**（不属本 issue）：慢的**次项**是传输面——`/app/aftersales/assets/*` 实测
  **无 `Cache-Control`**（宿主缓存策略只覆盖 console 面）、且**本站全站无压缩**（`platform.shanhaiyiguo.com`
  带 `Accept-Encoding: gzip` 仍裸传 1.26 MB / console 1.41 MB）；压缩归 openship edge
  （`routingConfig.proxy`，同 host 的 `huopan` 已有 gzip 实测先例），缓存策略归宿主那一份既有策略
  盖全静态面，**两者另案**。

- 2026-09-22（**M2b 启动前裁决落档**，与数据栈分层 spec 同日拍板。**本轮只改文档，只加注记、
  原文不删改**；数据栈侧六项见 `2026-09-21-data-platform-layered-design.md` §10 拍板记录）：
  ① §2.1 表后加拍板注记：**历史附件不迁行**——`ticket_attachment` 只装新 ZOS 附件，存量
  `damage_images`（无极 COS）不进表（消除与 §2.3「COS 原值原地」的矛盾：COS URL 进
  `object_key` 会被 ZOS presign 签错桶；历史附件在无极系统查看，外链展示另立题）；
  ② §2.1 表后加拍板注记：**`department` 移出 M2b**——14 张源表无部门表，无源可迁，需要时另立项；
  ③ §5 #12 加拍板注记：**GC 触发 = openship job 定时打 manage 面端点**（端点需 manifest 声明 +
  门卫双核对；N 天值/软删宽限/dry-run 留给实施计划定）；
  ④ §3.1 加拍板注记：**M-T8-3 移出 M2b**，拆独立 issue **#155**（API 扩面非数据迁移，
  原文「归 M2b」为悬空指针，订正为归 #155）。

- 2026-09-16（**M3c 拍板结论落进架构与协议文档**——提案「架构先行」的第二步。**本轮只改文档，
  实现代码一行未动**）：
  提案（`docs/superpowers/specs/2026-09-16-m3c-tenant-storage-protocol-design.md`）经人拍板 7 条
  （清单见其 §8），本轮把结论写进**规则正文**：`docs/architecture.md` 新增 **§4.3**（机制 + 逐条
  不变量对照）与 **§5 扩展点第 9 条**；`docs/module-protocol.md` 新增整节**「租户级配置注入：
  `storage`」**（manifest 可选字段形状与语义、context 键 `TENANT_STORAGE` 与 `TenantStorageConfig`、
  注入只在**模块 API 子树**、**不声明就不 set**、「声明的是能力不是租户」的安全性质、兜底语义、
  「加而不改」的兼容性论证）。
  **本文件 §2.3 两处订正**：
  ① **「启用判定」按裁定 (a) 写准**——它判的是**「是否 BYO」**（租户行有配置 = 自带存储），
  是**运营/UI 概念、不影响 503 语义**；原文两句自相矛盾（既说 env 作兜底，又说「启用 = 租户行
  存储配置存在」，而走平台桶的租户照样有可用存储）；
  ② **记一笔：附件行需加 `storage_ref`**（裁定①，**M3c 范围内**）——只记 `object_key` 而预签名
  用当次解析的配置 ⇒ 配置一变，存量行下载链接指向新桶 ⇒ `NoSuchKey`，客户端表现为「附件打不开」
  而**平台侧静默**（预签名是本地计算，平台发不出这个错）。并记下它的**边界**：`storage_ref` 解决
  「指向哪个桶」，**不解决「用哪套凭据读它」**（凭据是密钥、不进行）——回滚清空租户行这类场景里
  桶认得出、凭据没了，仍需人工处置。
  ⚠️ **只动了文档**：SDK 类型 / manifest schema / loader 投影中间件 / 模块侧的改造**均未开始**，
  待后续期；`docs/module-protocol.md` 那节是**待落地**的契约（照本仓规矩，文档先行）。

- 2026-09-16（**M3b-2 计划期：实读代码后补四处集成面**，issue #83。**本轮仍只改文档不动码**）：
  写实施计划时把「移动端要挂进宿主」这条路**逐条对过真代码**，发现设计稿（上一条）漏了四处
  **必然推论**，全部补进 **§3.2 新增节「壳与宿主的四个集成点」**：
  ① **I1 loader 没有 userApp 的 SPA 兜底** ⇒ 深链/刷新被 `app.ts` 的全局 `app.get('*')` 兜成
  **console 的** index.html；② **I2 `vite base`** 不设 `/app/aftersales/` ⇒ 与 console 的
  `/assets/*` **同路径撞车**；③ **I3 `pnpm-workspace.yaml` 的 `modules/*` 不含 `modules/*/mobile`**
  ⇒ 不是 workspace 包 ⇒ 不构建 ⇒ **正中设计稿反复警告的那个静默陷阱**（且是同一形状的**第三次**
  复现）；④ **I4 CI smoke job 只构建 web** ⇒ 断言无产物可断。
  另**订正三处**：⑤ **shim 表对象 6 → 5**（`wechat_openid` 是退役项，`users`/`outbound_detail`
  在源侧调用图里但属死码/已定不做，连函数一并裁）；⑥ **两页移植程度不同**——登记页≈直搬、
  **提交页 = 改造**（源侧订单驱动 vs 域侧商品驱动 + `SubmitBody` 只 5 键 + `generateOrderNumber`
  整个删掉），且**两页各自的前端微信 OAuth 块都要摘**（不只 `wechatOpenidVerify.vue`）；
  ⑦ **未登录补 `/silent?next=` 回跳**（用户 2026-09-16 裁定）——现行 callback 恒 302 到 `/`，
  「能进移动端页」靠的是再点一次公众号菜单，**链路本不闭环**；补时必须校验 `next` 为同源相对
  路径（**开放重定向**）。
  §3.4 期表 M3b-2 行同步：本期**不是纯模块内**，含四处宿主/构建面改动。

- 2026-09-16（**M3b-2 设计收口**，issue #83。M3b-1 已合并上线）：
  ① **§3.2 整节重写**（原文自述「只定边界，**未收口**」）——落点/构建、三 shim 的收窄口径、
  两页 + 小路由、`clientRequestId` 的三条语义、未登录跳转、明确不做；
  ② §3.4 期表 M3b-2 行同步；③ §5 补第 13 条（**端到端本地验不了的边界**）。
  **三条值得单记的探查结论**：**构建自动接上**（`Dockerfile.server` 是 `pnpm -r --if-present build`，
  mobile 作为 workspace 包带 build 脚本即可）；⚠️ 但 **`loader.ts` 的 `if (!existsSync(dist)) continue`
  是静默跳过** ⇒ 「构建没跑」表现为「API 照常、移动端 404」，**必须配 `smoke-load` 机检**；
  `clientRequestId` **提交成功后必须轮换**——不轮换的症状是「第二笔被幂等判重、静默返回第一笔，
  而前端显示提交成功」。**本轮只改文档不动码**；实施计划另出。

- 2026-09-16（**M3b 探查后重定范围：M3b 不是纯前端整迁** ⇒ 拆 M3b-1/M3b-2，issue #81）。
  M3a 合并上线后开 M3b。**实读源仓库**（`~/Documents/mytechcode/wuji-2`、`wuji-1`）后推翻了
  「纯前端整迁」这个前提：**移动端依赖一批平台上不存在的后端面**。
  ⇒ ① **新增 §2.5**（员工登记与审批）——新表 `employee_approval`（**防重靠部分唯一索引**，
  因为源里那句「您已有待审批的申请」是前端判的）+ `employee_store`（源是多门店逗号串、
  平台原为单值 FK ⇒ **规范化成关联表**）+ 5 个端点（访客面 3 / 管理面 2）；
  ② §2.1 表清单、§2.2 端点块与分面表同步；
  ③ §3.1 加「申请审批」页签（**加而不改** M3a 现有页签与 `POST /employees/:id/approve` 语义）；
  ④ §3.4 期表把 M3b 拆成 **M3b-1（后端扩面 + 管理端闭环）先做** / M3b-2（移动端）依赖它；
  ⑤ §3.2 订正两处：旧的「停用闸门缺口」（M1 已补）与**我上一轮写的「无存量缺口、纯前端整迁」
  （已被探查证伪）**，并记下 `wuji-2` **没有入口/router** ⇒ Vite 壳是**我们造的**。
  **探查中两条依赖已被 M2a 的 API 设计解掉**：订单选择（`SubmitBody` 不收 `relatedOrder`
  ⇒ 移动端不选订单，订单档案归 M2b）、`wechatOpenidVerify.vue`（前端做 OAuth，已由 M1 宿主路
  取代 ⇒ **退役不迁**）。**本轮只改文档不动码**；实施计划另出。

- 2026-09-16（**M3 拆分 + M3a 设计收口**，issue #79。M2a 已合并上线，M3 是下一个开发期）：
  M3 原为一行，核代码后拆成三件——**三件不是同一条轴上的**：M3a/M3b 是**前端移植**，
  M3c 动**模块接入协议**（影响面最广，且**不在试点关键路径上**，单租户形态下 env 已成立）。
  ⇒ ① §3.4 期表拆成 M3a/M3b/M3c 并标出优先级；
  ② §3.1 **收口**：交付形态定为「**1 个 console 条目 + 模块内 tabs**」（`console-menu.ts`
  里模块条目是**平铺**的、manifest 的 `frontend.console` 是扁平数组不支持嵌套 ⇒ 用子路由
  而非改协议）；补**页面 ↔ 端点映射表**与**砍掉项**（批量删除/导出/员工导入/品牌筛选/
  状态计数——**都没有端点**，且客户端导出与「服务端分页」直接冲突）；写明
  **`/rules` `/employees` `/stores` 不回 `total`**（即 §5 的 M-T8-3）⇒ 那三页**单页展示、
  不摆假页码**；写明**处理弹窗不显示预估金额**——`process` 端点只在提交后返回 `amountMinor`，
  而 §0.3 把「前端算金额」列为要消灭的模式，**前端不引入第二份公式**；
  ③ **§3.2 订正**：原写「连带补 userApp 停用闸门」，**该工作 M1 已完成**
  （`loader.ts` 的 `mount()` 有实现、`module-protocol.md` 有记载、issue #66 已勾选）
  ⇒ M3b **无存量缺口、是纯前端整迁**。
  **本轮只改文档不动码**；M3a 的实施计划另出。

- 2026-09-16（**M2a 已合并上线后，用户提出的多租户问题** ⇒ 当场裁定「方向 C」，**只改文档不动码**）：
  用户问「不同租户都装了这个模块怎么办？ZOS 是要可以配置的」。核代码后确认这是**真缺口**：
  `modules/aftersales/index.ts` 在 `createRouter` 里 `zosConfigFromEnv(process.env)` 建了一个
  **装载期单例**，而 `ModuleContext` **只有 `pool`** ⇒ 多租户共用一份凭证，**没有任何按租户的接缝**。
  根因是**本 spec 自身的不一致**：§1.3 把公众号凭证放在**租户行**，§2.3 却把 ZOS 放在**全局 env**，
  §4 #5 还专门把两者对立着写（「只有 ZOS」需要 env 键）。
  ⇒ ① §2.3 改写为**两阶段**：M2a 的 env 形态**明确限定单租户部署**；**目标形态（M3）＝每租户可配、
  凭证落租户行、启用判定＝配置存在**（与公众号同构）；② §3.4 的 M2a 行标注该边界、M3 行加入收口项；
  ③ §4 #7 把「`ModuleContext` 每租户配置注入契约」列为 M3 落地物；④ §5 补第 10 条（该边界）
  与第 11 条（`sanitizeOrgSegment` 命名空间碰撞，**登记未裁定**）。
  同日另补 §5 第 12 条：**孤儿附件没有 GC**（T10 上线后验证实测，M2b 收口）。
  **本相位不改任何代码、不加迁移**——按规矩「架构先行」，且协议扩展须**先改
  `docs/architecture.md` + `docs/module-protocol.md` 再动码**。

- 2026-09-15（M2a 开工前**回读订正**：§2.1 漏列 `ticket_attachment`）：§2.1 自述「数据模型」，
  却只列了 `ticket`/`ticket_rule`/主数据/`department`/`archive_*`，**没有附件表**——而 §2.2 声明了
  `POST /attachments` + `GET /attachments/:id`、§2.3 定了 ZOS key 规范与预签名直传、§2.1 的
  `ticket` 行又写着「附件引用」。三节都假定它存在，表却漏了 ⇒ 补一行（含 `ticket_id` 可空
  这一非显然点：预签名早于落库，行先落在 `client_request_id` 上，提交时认领）。
  本轮**不改任何设计**，只把已成事实的表补进清单——`ticket_attachment` 自 M2a 计划定稿起
  就在 `001_init.sql` 里（7 张表），此处是文档追平代码。

- 2026-09-15（M1 已合并后**回读订正**，两处旧措辞与落地物不符）：
  ① §4 #5「`.env.example` 增键：公众号 + ZOS」——**公众号半边是错的**：M1 落地后凭证在
  **租户行**（`platform.tenant.wechat_oa_app_id/secret`，见 `apps/server/src/migrations/005_tenant_wechat_oa.sql`），
  `packages/auth-core/src/wechat-oa.ts` 的 `{appId, secret}` 是**入参**不是 env 读取
  ⇒ **没有任何公众号 env 键**，`.env.example` 只需增 ZOS 五个。
  ② §3.4 的 M1 行「`login_methods` 新值」——与 §1.3 已定的「启用判定 = 租户行配置存在，
  不动 `login_methods` 白名单」**自相矛盾**，M1 按 §1.3 落地。此行旧措辞留着会误导
  M2a 的实施者去找一个不存在的白名单改动。

- 2026-09-15（写 M2a 计划时：三处收口，仍是**约束倒逼**，非口味）：
  ① §2.3 附件 key 段 `{ticket_id}` → **`{ticket_ref}` = 客户端幂等键**——移动端「先传图后提交」，
  预签名早于工单落库，那一刻无库内 id 可拼；该段改放 `client_request_id`（同时是 §2.2 的提交
  幂等键）。这是本节唯一一次改**已定的 key 规范**，理由是原规范在真实时序上不可实现。
  ② §2.1 主数据行拆开：M2a 只建 `store`/`product`/`employee`/`region`（四张各有源表），
  **`department` 归 M2b**——§3.3 源表清单里没有部门表，且 §2.2 主数据面无它的端点，
  M2a 建它＝照猜写 DDL（与 `archive_*` 同规矩）。
  ③ §2.2 管理端面补回 `POST /employees`——上一轮把散文摊成表时漏抄，而 §2.2 散文行原本有它
  （员工注册是 console 侧流程，§3.1）。**同轮内的自相矛盾，按更完整的原始清单修**。

- 2026-09-15（写 M2a 计划前：两处范围收口，均由**平台固有约束**倒逼，非口味调整）：
  ① §2.2 增「路径按 scope 分面」——协议规定同一 `(method, path)` 只能声明一次、一条声明只带一个
  scope（`manifest.ts` 的 superRefine 拒绝重复），故「管理端看全部工单」与「访客看自己的工单」
  **不可能共用 `GET /tickets`**；访客面统一收进 `/guest/*` 前缀，端点清单由散文改成双面表。
  ② §2.1 `archive_order` / `archive_order_item` **建表归 M2b**——其唯一消费者是 M2b 迁移脚本，
  而源 `group_buying_*` 字段至今无实测样本，M2a 建表＝照猜写 DDL；M2a 只留 `ticket.related_order`。
- 2026-09-15（M2a 设计依据：工单域源码实证，**新增 §2.4**）：为写 M2a 计划回读 wuji-1 源码，
  把要复刻的业务内核钉死成文——**金额公式**（`(报损数量 − 基本数量×比例) × 基本单价`，负数取 0，
  取整到分；源在 `afterSalesWorkOrderManage.vue:687-705`，**目前跑在浏览器里**）、**三态状态机**
  （`pending|completed|cancelled`；`types/afterSalesWorkOrder.ts:60` 那个含 `processing` 的 4 态版
  **全仓零写入，是死声明**）、**金额类型 `ratio|fixed|reject`**（`fixed` 的金额是**操作员输入**而非
  计算值 ⇒ §0.3「前端金额不采信」在此有**明写的例外**）。§3.3 实证表补 3 行（`refund_ratio` 注释
  与值不符、同概念多份声明打架、审批状态三套词表），§5 新增 #9。
  **金额单位问题拆解**：工单域由源码实证为**元带分精度**（§5 #7 ①），接龙域仍未定（②）。
- 2026-09-15（M2a 开工决策，用户拍板）：**两条前置项落定**——① §3.3 活库一致性 = **一次性快照 +
  空闲窗口**，数据迁移**整体后置于代码开发**，M2 据此**拆成 M2a（代码，即刻开工）/ M2b（数据，
  择窗口另出计划）**；② §2.1 新增「金额表示」= **目标表一律整数分，永不浮点**，源侧单位
  （分/元）的解释**收敛到 M2b 迁移脚本的一处转换**——§5 #7 随之从「开发期前置」降为
  **「迁移期前置」**（M2a 的服务端金额计算不再被它卡住）。§5 #1 相应改写。
- 2026-09-15（M2 前置调研，真机实测）：**原「第一未知数」销账**——无极托管库走只读 HTTP API
  可拉（非直连/非导出文件），§3.3 重写为「通道口径 + 14 张源表清单与实测行数 + 不合理实证表」。
  §5 边界 #1 由「导出方式未确认」换为「活库一致性策略未定」，并新增 #7 金额单位待问、#8
  `wechat_openid` 确认不迁。实证要点：`size` 上限 15000、`limit/skip/offset` 静默忽略、
  `schemaid`+`schemakey` 严格双因子、`employee_info.openId` 与 `employee_info_approve.openid`
  同概念两拼写。**键值一律不落文档**（在哪、怎么取：wuji 后台 → M2 落 openship env isSecret）。
- 2026-09-15（Task 6 实现轮，审查 I1+M1）：§1.3 增两处落定——① 回调 BAD_CODE 写 audit
  `login.fail`（actor=显式匿名桶 `wechat-oa-anon`），与企微母本「BAD_CODE 只计数不写
  audit」是**有意分叉**（访客路无 NO_ACCOUNT/JIT 后续分支，no-openid 是唯一内容物失败），
  勿以「统一口径」为由抹掉；② 访客 session 的 scopes 刷新不查 Casdoor（openid 无 Casdoor
  账户，查了必清会话——7 天 TTL 实际活不过 5 分钟），改按已启用模块 guest 码重算重签，
  停用即掉码在 session 层延续。
- 2026-09-15：初版。brainstorming 四问定方向（§0.2），三节设计（拓扑身份 / 数据API附件 /
  重写迁移分期）逐节确认后落盘；附件按用户修订：试点直连天翼 ZOS、存量不搬运。
- 2026-09-15（补3）：规划期两处定形——wechat-oa 非 console 登录 tab（启用判定=公众号配置
  存在，不动 login_methods）；访客 scope 走 manifest `guest:{scope}` 声明（协议小扩展，
  宿主按已启用模块发放）。
- 2026-09-15（补2）：用户订正身份模型——移动端是**外部客户**（非内部员工）：openid 签
  访客 session（不建 Casdoor 账号、scope=aftersales:guest 按订阅发放），业务资格由模块
  按绑定/审批状态判定；内部员工一律 Casdoor。§1.3 重写、§2 增 scope 分层。
- 2026-09-15（补）：应用户要求增 §0.3「迁移即重构」原则——无极前端直调/无事务模式不
  翻译，按标准开发范式重构（服务端权威金额、单端点事务、服务端分页过滤、单测门禁）。
