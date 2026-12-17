# 数据面 duckle console 的声明式定义（调度下沉）

> 上位决策：`openship-platform` 仓 **ADR-0014**（业务调度改用 duckle 自带调度器）。
> 实施步骤与全部实测证据：`docs/superpowers/plans/2026-09-26-lemeng-scheduling-via-duckle.md`。
>
> **Agent 自主加管线（不重启 / 不重新部署）SOP**：唯一事实源在 team-harness
> `docs/standards/agent-add-pipeline-without-restart.md`（2026-11-07 真机验收；本仓只放指针，不复制正文）。

> 🔴 **本文件往下到「告警 alerts.json」一节为止的「薄管线 / wrapper」内容是历史形态，已于
> 2026-09-29 退役**：薄管线 `.run.json` 删于 #364（切 L0/L1），wrapper `/opt/lemeng-run.sh`
> 及其 compose 挂载删于 #382。下文保留是因为那三条 `code.shell` 实测依据与告警接线结论
> 仍被现行 L0/L1 形态引用；**表里的 `pipelines/*.run.json` 已不存在，别照着建**。
> 现行目录内容见 `pipelines/` 实际文件（L0/L1）与下方「L0 形态管线」一节。

本目录放**每个账套的 console 需要的东西**，由部署步骤 **seed 进该账套的 workspace 卷**
（console 只认自己 workspace 里的 `schedules.json` 与 `pipelines/`）：

| 文件 | 是什么 |
|---|---|
| `pipelines/lemeng.dim.branch.run.json` | **薄管线**：跑门店维（单 `code.shell` 节点调 `/opt/lemeng-run.sh dim`） |
| `pipelines/lemeng.dim.item.run.json` | 薄管线：跑商品维 |
| `schedules/3120.json` | 账套 3120 的调度定义（门店维 UTC 02:00 / 商品维 UTC 11:00） |
| `schedules/64188.json` | 同上（账套 64188） |

**为什么是「薄管线」而不是把守卫搬进管线**：见计划 Task 2 的留档 —— `ctl.setvar` 的值
**不能用在 sink 路径中间**（引擎发 SQL 拼接，写文件语句的目标路径不接受表达式），
而 dim 的 `…/snapshot=<日期>/all.parquet` 正是路径中间 ⇒ 日期这类「每天变」的值必须**编译期**来自环境。
⇒ 仍由 `/opt/lemeng-run.sh` 按显式时区算好再传进去，**dim 管线一行不改**（S3-a 刚验证过）。
宿主与容器**共用同一份守卫逻辑**（脚本加了个 `LEMENG_IN_CONTAINER=1` 的调用模式，见 PR #224）。

## ⚠️ 薄管线为什么必须长这样（四条实测依据，缺一条就是静默错）

1. **`code.shell` 不会因非零退出让管线失败。**
   实测：节点 `exit 3`，整条管线仍报 `status: ok` —— 退出码只是**一行数据**。
   ⇒ 必须跟一个 **`qa.contract`** 判红：`rules = { exit_code: "in_range:0,0" }`
   （落地报错长这样：`Data contract violated: in_range(exit_code, 0.0, 0.0): 1 row(s) failed`）。
   用 `in_range:0,0` 而**不是** `in_set:0` —— 前者在本仓生产管线里已在用，后者未验证。

2. **判据后面必须有 sink，否则判据根本不被求值。**
   实测：引擎是**惰性**的（预览里每个节点 `kind` 都是 `view`）。`gate` 当叶子时，
   `exit 3` 照样 `status: ok` —— **判据形同虚设**；补一个 sink 之后才报错。
   ⇒ 薄管线**必须以 sink 收尾**（这里用 `snk.csv` 落到 `/workspace/logs/`，顺带当运行记录）。

3. **console 必须显式给 `--duckdb`。**
   实测：不给时每次触发都记 `last_run_error: "DuckDB engine isn't installed yet."`（管线没跑起来）。

4. **判据类节点（`ctl.die` / `ctl.log` / `ctl.warn`）的上游不能是「没被物化的远程惰性源」（2026-12-16，生产 console 0.7.4，#3265）。**
   实测：`src.minio` 默认是 `VIEW`；`ctl.die`(has-rows) 的判据是一条**裸计数**
   （单起 duckdb 进程跑 `SELECT count(*) FROM "<上游>"`），这批语句**不带连接的会话设置** ⇒ 读不出远程对象，
   而**引擎把读不出来当 0 行** ⇒ 哨兵静默放行（旧天文件 9,447 个键、新数据 1 个键，run 照样 `status: ok`）。
   ⇒ 在远程源与判据之间放一段 **`pureSql` 自己 `CREATE OR REPLACE TABLE`** 的 `code.sql`（先例 `lemeng.recon.preagg` 的 `pday`，
   `day.recollect` 的 `prevkeys`）：远程读取落在「失败即 run 失败」的阶段里，判据读本地表。
   别靠「给源节点多挂一个消费方」——引擎确实会给被消费两次以上的节点建 `TABLE`，但那是内部启发式，变了又是静默失效。
   验收看 `runtime.log` 阶段表的 `rows` 是不是数字（`None` = 判据没被求值）。
   ⚠️ 一次性工作区里把远程源换成本地 parquet 做的端到端验证**证明不了生产会拦**——负向探针要在生产 console 做。

## 失败告警怎么接（2026-09-26）

**接在 wrapper 里，不接在管线的 `ctl.try`** —— 因为 `ctl.try` 的配置**未建模**（schema 只有 `notes`），
靠猜属性名配它得到的会是「**静默不生效**」。wrapper 里一个 `EXIT` trap 覆盖**所有**失败路径，
且**只有一份代码**。

- 只在该变量为 `1` 时告警：`LEMENG_NOTIFY`（**薄管线会设它**）⇒ 人工/诊断跑失败不刷告警群
  （噪声会让人开始忽略告警，那比没有告警更坏）；
- 通道：企微机器人 webhook，URL 走 **project env 的 `WECOM_WEBHOOK_URL`**；
- 缺 URL 时打 `NOTIFY_SKIPPED`（**不静默**）；**告警绝不改退出码**（别把判红变成绿）。

## 引擎原生告警 `alerts.json`（2026-09-27；链路经 OpenObserve，端到端实测通过——末跳群侧两条消息为目视确认开环）

> **本节是本链路的机制细节唯一正文**（三跳链路/凭据/模板/排障口径）；监控**职责分工终局**与执行状态
> 在正典 `docs/data-platform-handbook.md` §1.5.3（执法器 skill `data-monitor`），两处冲突以正典为准。
> ⚠️ 排障/审计口径：OO **API 认 org identifier 不认显示名**（org 显示名 2026-10-22 起是 `mytech`，旧称 `miyuan`；identifier 是长随机串）——
> 先列全 org 再查，别按显示名猜（2026-10-10 错查 `default` 得「0 规则」假阴性的教训）。

**与上面那条并存，不替换** —— 两条覆盖不同的面：

| | wrapper 的 `EXIT` trap（上一节） | 引擎原生 `alerts.json`（本节） |
|---|---|---|
| 覆盖 | 「wrapper 自己判红」（采集/自证失败） | 「引擎把这次 run 记成非 ok」——**含 wrapper 之前就失败的路径**（源不存在、DuckDB 起不来、判据失败…），这些 wrapper 看不见 |
| 门槛 | 仅 `LEMENG_NOTIFY=1`（薄管线会设）⇒ 人工/诊断跑不刷群 | 无门槛：打进这个 console 的 run 都算 |
| 凭据 | project env `WECOM_WEBHOOK_URL` | OO 三键：project env `OO_BASE`/`OO_ORG`/`OO_AUTH(isSecret)`（与数据面机 `/etc/openobserve-ingest.env` 同名同值——那份是**宿主**凭据面，容器不读它，容器侧走 openship project env 整体注入） |
| 事件 | 只有失败 | `failure` + `recovery`（恢复通知**不受冷却压制**，源码 `Event::is_all_clear`） |

- **投递链路（2026-09-27 用户拍板 + 端到端实测通过；机器侧证据止于 OO 告警 firing——企微群侧两条消息为目视确认开环，见 #210 待确认项）**：引擎 POST → OO JSON 摄取
  （`${ENV:OO_BASE}/api/${ENV:OO_ORG}/data_alerts/_json`，`Authorization: Basic ${ENV:OO_AUTH}`）
  → OO 告警（org=mytech，旧称 miyuan；**scheduled 1 分钟频次**两条：`data_alerts_failure` / `data_alerts_recovery`
  ——⚠️ realtime 评估器在本部署实测**不触发**（现存 12 条生产告警也全是 scheduled），故用调度频次，
  延迟 ≤1 分钟；silence 10 分钟与引擎冷却 15 **刻意错开**；分两条是因 OO 条件只 AND 不能 OR，
  合并会把恢复消息用 silence 存没）
  → OO 目的地 `data_alerts_wecom`（http 模板 `data_alerts_wecom_markdown`＝企微 markdown 形状；
  **企微群机器人 URL 只存 OO 服务端，不进仓**）→ 企微群。
  证据链与三跳排障口径（流里见行 / 告警触发记录 / 目的地投递错误）见 issue #210 终态评论与
  `alerts.json` 头注。旧案「引擎直发企微 errcode 40008 假绿」与「经 Novu 落个人」均已推翻（路线对比见 #210）。
- **文件位置**：`deploy/duckle/console/alerts.<源系统>.json`（#419 起按源系统分文件，今天 = `alerts.lemeng.json`）→ seed 进该账套 workspace 卷的 **`/workspace/alerts.json`**
  （**不在** `/workspace/pipelines/` 里）。字段语义、冷却计法、凭据来路都写在**文件头的 `_note`**
  （serde 无 `deny_unknown_fields` ⇒ 未知键被忽略；实测无 parse 报错）。
- **生效动作**：`/workspace` 是卷 ⇒ 与 `schedules/`、`pipelines/` 同类，**seed + 重启容器**即生效
  （SOP §F.2 第 1 类，**不必定向部署**）。更强的一条：`alerts::load()` 在**每次 notify 时现读盘**
  ⇒ 严格说连重启都不需要。**但 seed 那步不能漏**——漏了 = 改了没生效**且不报错**。
  （改 **env 键**另说：env 是容器创建时注入 ⇒ 必须 refresh 重建容器才拿到新值，2026-09-27 实测。）
- **2026-12-17 治理（#3267）**：`channel` 必须是**字符串枚举**（`"webhook"`）+ 同级 `url` / `headers`（对象，值为字符串）；写成嵌套对象等形状错 ⇒ serde 解析 `invalid type: map, expected variant identifier` ⇒ **整个文件作废、该 console 全部告警哑**（容器日志每个 tick 刷 `duckle: parse alerts.json: …`）。2026-11-26 加入的 `lemeng.lake.compact` 曾写成嵌套对象 ⇒ 3120 告警 11-26~12-17 空窗 20 天；64188 停在 11-10 旧文件、不报错但缺 `month.compact`/`lake.compact` 两条规则（两卷 12-17 已换成仓内版）。现在 `scripts/check-console-alerts.mjs` 按引擎 serde 形状校验（channel 字符串枚举 / url 非空 / headers 字符串值对象），`console_drift` 逐卷比 `alerts.json` / `owners.json`。排障：先 `docker logs … | grep 'parse alerts.json'`；**没有 parse 报错 ≠ 规则命中**（仍看 OO `data_alerts` 行或 `.duckle/alert-state.json`）。
- **🔴 覆盖边界**：只覆盖**打进这个 console 的 run**（`/workspace/pipelines/` 下的薄管线）。
  **零售的每日生产 run 走 openship job、落在另一个卷 ⇒ 本规则看不到它**，零售面告警待 W2。
  **别把本文件读成「采集全链路的告警」。** 另：账套 **64188 的卷尚未 seed 这版**（要不要切是独立决定）。

## L0 形态管线的观测面与排障口径（2026-09-28 Wave 1；#276）

> **本节只放口径与指针**；阈值理由 / 取舍正文在 `alerts.json`、`owners.json` 两个文件的 `_note`
> （⑨ / ⑧），以及管线自己的 `_note` ⑧。**有冲突时以那三处为准**（本节不复制正文）。

L0 形态（一条管线替代「薄管线 + shell + 重管线」，正典 §1.1.7）**没有 `snk.csv` 运行记录**。
首例 = `pipelines/lemeng.dim.branch.l0.json`。三件事各归谁：

| 面 | 落点 | 备注 |
|---|---|---|
| **排障入口** | **引擎回执**（`runs/receipts/`） | 不是文件凭证——回执由引擎自产，**不用投递**（正典 §1.6 派生物表） |
| **写资产（`assets`）** | **运行记录**（`runs/<pipeline_id>.json`，数组、留 50 条） | 🔴 **`assets` 只在运行记录里；回执对任何管线都不带 `assets`**——两个词曾在本节与 issue #316 混用，2026-09-29 实测订正，**以本条为准** |
| **失败告警** | `alerts.json` 的 `lemeng.dim.*.l0` 规则 | ⚠️ 按**形态末段**分组，不是宽 glob；取舍见 alerts.json ⑨ |
| **新鲜度 SLA** | `owners.json` 的湖对象条目（`snk.minio` 目标） | 过渡期两套资产并存，形状见 owners.json ⑧ |

### 排障三问怎么答（L0 管线，容器内经 openship MCP 的容器执行端点）

| 问 | 答法 |
|---|---|
| **今天跑没跑** | `runs/receipts/` 里 `run-*<pipeline_id>*.json` 的 `startedAt`（⚠️ 判触发看 `startedAt`，`schedules.json` 的 `last_run_at` 是**完成**时刻） |
| **几行** | 同一份 receipt 的 `nodes.sink.rows`（= 落湖行数） |
| **什么状态** | receipt 的 `status` + 逐节点 `nodes.<id>.status/rows/durationMs`；逐节点时间线看 `logs/<pipeline_id>/runtime.log`（每次 run 首尾各一行 `run_started`/`run_finished`） |

一条命令答完三问（容器内 `python3` 恒在，不必装 `jq`）：

```sh
python3 -c "import json,glob,os;fs=glob.glob('/workspace/runs/receipts/*branch_l0*.json');f=max(fs,key=os.path.getmtime);r=json.load(open(f));print(os.path.basename(f),r['status'],r['startedAt'],'sink_rows=',r['nodes']['sink']['rows'])"
```

⚠️ **回执有保留上限**（`runs/receipts/` 200 条、`runs/` 50 条/管线——正典 §1.6）⇒ 它是**近期**
排障入口，不是长期审计账。日频管线 ≈ 200 天。

> 📌 **平台读面（#1001）**：数据面 MCP 的 `list_pipeline_runs` / `get_pipeline_run` 读的就是本目录——
> 部署期把 `<workspace 卷>/_data/runs` 以 `:ro` bind mount 挂进 platform-core server，
> 用 `DATA_RUN_DIRS=<账套>=<挂载目录>,…` 声明。**只挂 `runs/`**，不挂 `connections/` 等凭据目录。
> 卷名由 openship 生成（`openship-<project>-<service>-ws`），项目重建会改名 ⇒ 挂载配置要随之巡检。
> ⚠️ 实测（2026-10-23）：`runs/receipts/` 已有 5137 / 4884 条，**远超上面写的 200** ⇒ 保留策略待核实。

### 🔴 新增 L0 管线的硬前置：**重建 catalog**

`owners.json` 的新鲜度**依赖 catalog**（见其 ②）：catalog 是**静态扫描 `pipelines/` 的产物**、
不是每次 run 现推 ⇒ **管线文件进卷后不重建 catalog，该管线的 run record 整条不带 `assets` 字段**
（2026-09-29 复核订正：当时据「三次 L0 run 的回执全无 `assets`、同日薄管线正常带」得出「L0 有问题」——
**那个对比本身不成立**：**回执对任何管线都不带 `assets`**，两边其实都没有。真正该看的是**运行记录**
`runs/<pipeline_id>.json`：重建 catalog 前**运行记录**整条无 `assets`，重建后才有）。
⇒ 新 L0 管线**上线清单必须含**：

1. seed 管线 + seed `alerts.json` / `owners.json`（同路，进 `/workspace/`）+ 定向重建容器；
2. **重建 catalog**（Operator `POST /api/catalog`，或容器内 `duckle catalog build --workspace /workspace`）；
3. 跑一次成功 run，确认**新的运行记录**（`runs/<pipeline_id>.json` 最新一条）带 `assets` ⇒ 新鲜度时钟才起算（历史 run **不追溯**补）。

⚠️ 自查「规则挂上没有」按 `owners.json` ⑤：freshness.json 里该资产**出现且非 unknown**；
恒 `unknown` = 规则没挂；恒 `stale` 而管线确在成功跑 = 时钟没起算（查第 2 步）。

## ✅ 调度器的实测事实（2026-09-26，本地真跑）

| 事实 | 证据 |
|---|---|
| **cron 按条目的 `timezone` 解释**（2026-11-04 复核，取代旧结论） | `0 0 * * *` + Asia/Shanghai 的 `lemeng.retail.close.l1` 实测 `startedAt 16:00:35Z`（= 00:00 CST）；`0 14,16,18,20,22 * * *` 的 `lemeng.dim.item.l0` 实测 `12:01Z`（= 20:00 CST）⇒ 条目 `timezone` 生效。⚠️ 旧行「cron 按 UTC 解释」（2026-09-26）是条目**未带 timezone** 时的实测，对现行条目已不成立；W2 profiler 的 `10 5 * * 0` Asia/Shanghai = **周日 05:10 CST / 周六 21:10 UTC** |
| **会重复触发**（不是只跑一次） | `last_run_at` 从 `06:57:03Z` 走到 `06:58:03Z`；serve 日志两条 `scheduled tick -> ok` |
| 失败**如实入账** | 失败时 `last_run_status=error` + `last_run_error=<原因>`（不是静默绿） |
| ⚠️ **`/api/schedules` 的 GET 只回定义、不回运行状态** | 它返回**以 `pipeline_id` 为键的字典**（**不是数组**），每条字段是 `{id, enabled, cron, intervalSeconds, intervalMinutes, planId, timezone, exclude, misfire, catchup}`——**没有任何 `last_run_*`** ⇒ 观测要读 `schedules.json` 或 serve 日志，别信那个 GET。<br>✅ **但它适合自证「定义加载了没」**：GET 到的条目数与 seed 的一致即生效（2026-09-26 实测：零售条目 seed + 重启后即出现在 GET 里，并带上了 console 补的 `misfire`/`catchup`） |
| `next_run_at` 对 cron 恒为 `null` | 不是故障（interval 形态才有） |

## 为什么「一账套一个 workspace」

- 调度条目**带不了自己的环境变量**（实测：提交时塞 `env`/`args`/`params` 会被**静默丢弃**）
  ⇒ 一个 console 进程只有**一套**凭据；
- 而 `LEMENG_TOKEN` 是**按账套绑定**的 ⇒ 两账套共用一个 console，必然有一个拿到错 token，
  且会**静默采错数据**（不是报错）。
⇒ 两个账套 = 两个 workspace = 两个 console 服务，各自一份 env（见计划 Task 3）。

## 门店清单 env 契约（#793 起）

| 键 | 语义 | 缺席/非法的后果 |
|---|---|---|
| `BRANCH_NUMS` | **对账底账**（静态 JSON 整数数组）：不再驱动采集，只用于「现算 vs 底账」反向漂移告警 | 形状闸判红（既有 `gv`） |
| `BRANCH_EXCLUDE` | 从 whoami 可见清单中**显式排除**的门店（JSON 整数数组，`[]` 或 `[99]` 形；管理中心类假店） | 形状闸判红 ⇒ **拒绝采集与写湖**（fail-closed） |

- **采集清单本体 = 每 run 的 whoami 现算**（可见 − `BRANCH_EXCLUDE`）⇒ 新店开张下一轮自动纳入，
  不再依赖手工同步静态清单；两键真值在 **openship 服务行 env**（不进 compose / 仓库——
  `env` 是容器创建时注入，改键必须 refresh 重建容器才生效，2026-09-27 实测）。
- 现算清单为空 ⇒ 判红（foreach 零 item = 静默空转）；漂移行以 `status='config_drift'` 走
  OO webhook 告警面（**不阻断**、不进湖）。64188 的排除清单是 `[]`（行为不变），是否排 99 另议。

## W2 profiler（`lemeng.metric_profile.*`，2026-11-04）

列画像管线：按租户逐关系跑 `qa.profile`（duckle 原生组件），追加写**仓** `data.metric_profiles`。
供 W2 候选生成（Task 5）读——平台侧经 `DATA_WAREHOUSE_URL`（warehousePool），**不是**平台库。
设计理由、采样口径与实测坑都写在两个管线文件的 `_note` 里；本节讲**投递要做什么 + 已知边界**。

| 文件 | 落地 | 角色 |
|---|---|---|
| `pipelines/lemeng.metric_profile.3120.json` | `/workspace/pipelines/` | 父：静态 21 条 L1 marts 清单 × 本租户 org → `ctl.foreach` |
| `pipelines/lemeng.metric_profile.relation.json` | 同上 | 子：`src.postgres` → `qa.profile` → 改形 → `snk.postgres`（append） |
| `schedules/3120.json`（追加条目） | `/workspace/schedules.json` | 周更：`10 5 * * 0` Asia/Shanghai（**周日 05:10 CST = 周六 21:10 UTC**） |
| `owners.lemeng.json`（追加条目） | `/workspace/owners.json` | 新鲜度：资产 `/workspace/logs/metric-profile-summary.csv`，`maximumAge: 9d`（父管线收尾汇总；**不锚仓表**——sink 在子管线里、父 run 记录不带 assets，锚表会恒 stale） |
| `alerts.lemeng.json`（追加规则） | `/workspace/alerts.json` | `lemeng.metric_profile.*` failure + recovery |
| `metric_profiles.ddl.sql` | **不 seed**（对仓执行一次） | 幂等建表（`create … if not exists`） |
| `ensure-metric-profiles.sh` | **不 seed**（数据面机宿主执行） | 建/验表脚本（见步骤 1；容器发现 + psql + 断言） |

**投递五步（顺序不能换）**：

1. **建表（固化为脚本，别靠记得手敲）**——openship 服务器级 exec，在**数据面机宿主**上：
   ```sh
   sh <检出根>/deploy/duckle/console/ensure-metric-profiles.sh          # 幂等建表 + 断言表在
   sh <检出根>/deploy/duckle/console/ensure-metric-profiles.sh --check  # 只验（新机巡检/重建后复核）
   ```
   成功字面量 `ENSURE_METRIC_PROFILES_OK:`；失败 `ENSURE_METRIC_PROFILES_FAILED:`（exit 1）。
2. **建连接 `connections/pgduck.json`**（console 3120 的 **workspace 卷内**；**不进仓**）：
   `{kind:"postgres", host:"pg_duckdb", port:5432, database:"warehouse", username:"platform", password:"<当前 PGDUCK_PASSWORD>"}`，
   `chmod 600`。🔴 **值必须是明文真值**：`ctl.foreach` 加载子管线时只替换 `${ITER_ITEM_*}`、
   **不展开 `${ENV:*}`**（2026-11-04 实测：同一份连接在顶层管线可用、在子管线里原样透传 ⇒ 认证失败）；
   MCP `create_connection` 只收 `${ENV:KEY}` 占位符 ⇒ 用它建的连接在本管线里必失败。台账见下。
3. **seed** 步骤 2 的连接 + 上表**前 5 个**文件（两个管线、schedules、owners、alerts；整文件覆盖语义）
   + 重启 console 使 `schedules.json` 生效。DDL 与脚本**不 seed**（它们在检出里直接跑）。
4. **重建 catalog**（`POST /api/catalog`）——否则运行记录不带 `assets`、`owners` 的新鲜度时钟不起算。
5. **首跑验收**：
   ```sh
   # 触发一次（约 100s；用 async + 轮询，同步口会挂到跑完）
   curl -s -X POST -H "Authorization: Bearer $DUCKLE_TOKEN" -H 'Content-Type: application/json' \
     -d '{"file":"pipelines/lemeng.metric_profile.3120.json","params":{}}' http://127.0.0.1:18080/api/run/async
   # 回读（仓）
   docker exec <pg_duckdb 容器> psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c \
     "select org, relation, count(*), max(profiled_at) from data.metric_profiles group by 1,2 order by 2"
   ```
   判据：父 run `status: ok`、`fe` rows = 21、收尾 `metric-profile-summary.csv` 一行；
   表里 21 个 relation 各一份画像 —— **约 263 行 = 21 关系 × 各自列数**（单租户、单批次，不含历史批次；
   实测 2026-11-04）。表是 append + `profiled_at` 进主键，跑多轮会累积，别拿总行数当判据。

### 🔑 明文连接台账（`connections/pgduck.json`）

| 项 | 口径（**写「在哪、怎么取」，不写值**） |
|---|---|
| 位置 | console 3120 的 workspace 卷内 `connections/pgduck.json`（容器内 `/workspace/connections/`）；**不是**仓内文件，git 里没有它 |
| 来源 | 口令 = openship project env `PGDUCK_PASSWORD`（console 容器 env 里也有同名键）；其余固定项见步骤 2 |
| 为什么明文 | 见步骤 2 的实测（子管线不展开 `${ENV:*}`）；容器 env 里本来就有同一口令，落盘不新增信任域 |
| 重建恢复 | 卷/容器重建后**必须重新落盘**同一文件（固定四项 + project env 当前口令，`chmod 600`）；漏了 = 下一次周更认证失败（alerts 会响） |
| 轮换 | 两处同步改：openship project env `PGDUCK_PASSWORD`（改后 refresh 重建容器，env 才生效）+ `connections/pgduck.json`。漏一处 = 认证失败 |
| 备份风险（**已知**） | 该 workspace 卷若进备份/快照，会带走**明文**仓库口令。暂无针对该卷的备份策略；将来做备份时要么排除 `connections/`，要么把库口令纳入轮换清单 |

### 已知边界（登记，不隐藏）

- **org 硬编码**：父管线驱动表写死 `'shanhaiyiguo-org'`（当前仓里 staging 表只有这一个 org）。
  多租户部署时要改成「租户 × 关系」笛卡尔积（子管线已参数化，只吃 `${ITER_ITEM_ORG}`）。
- **关系清单静态 21 条**：L1 声明新增/删除指标或换关系时，profiler **不会自动跟**。
  `scripts/check-profile-relations.mjs` 把父管线驱动表与 `dbt/semantics/l1_metrics.yml` 对照，
  差集非空打印 `PROFILE_RELATIONS_FAILED:` 并 exit 1。⚠️ **未接 CI**（2026-11-05 评审裁决：
  先作为人工/脚本闸，等 Task 5 链路稳定后再决定是否进门禁）。
- **采样 50000 不是 200000**：2026-11-04 实测 200k × 21 关系在**三份重负载并发**时把 pg_duckdb
  压到 crash-recover（`server closed the connection unexpectedly` + `consistent recovery state`）。
  50k 对「类型 / 基数 / null 率」判据没有损失；别为了「更准」把 limit 调回去。
