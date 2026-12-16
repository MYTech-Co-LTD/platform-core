// gen-retail-day-pipeline.mjs — 零售明细「整天重采」子管线的**生成器**（管线 JSON 不手编）。
//
// 产出（默认一次写两份 + 回写一个父管线引用）：
//   deploy/duckle/console/pipelines/lemeng.retail_order_line.day.json           plain：00:01 封版（close.l1）与手工回填用
//   deploy/duckle/console/pipelines/lemeng.retail_order_line.day.recollect.json  recollect：08:50 重采（windows.l1）用，多一段「新 ⊇ 旧」哨兵
//
// 用法（仓根跑）：
//   node scripts/lemeng/gen-retail-day-pipeline.mjs                      # 默认：day.json + day.recollect.json，并回写 windows.l1 的引用
//   node scripts/lemeng/gen-retail-day-pipeline.mjs --pages 160 --out <path>   # 派生高容量变体（plain 形）
//   node scripts/lemeng/gen-retail-day-pipeline.mjs --out <path> --prior-check  # 把带哨兵②的变体写到指定路径（测试 / 排障用）
//
// ── 与 lemeng.retail_order_line.window 的关系 ─────────────────────────────────────────
// **逐字沿用**它的取数节点形态：同一 url / connectionRef / responsePath / data.schema /
// checkpoint / paginationType，同一 flatten 投影，同一 qa.contract 规则。只改三处，
// 每处都有实测或门禁理由（见 docs/architecture.md §5.3 与
// docs/superpowers/specs/2026-10-20-retail-daily-partition-design.md）：
//
//   ① **窗口**：`time_from 00:00:00` ~ `time_to 23:59:59`（整天），不是单小时。
//   ② **页数**：默认 96。步 0 实测：3120 / 2026-10-17 整天 8,850 行 = 45 页；
//      历史峰值（2026-10-18）单账套约 13.2k 行 = 66 页 ⇒ 96 页留 1.45× 余量。
//   ③ **sink key**：去掉 `/hour=${ITER_ITEM_HOUR}`，落 `…/bizday=<Y>/all.parquet`（天文件）。
//
// ⚠️ **为什么读 `.window.json` 而不是在这里复制一份投影**：契约列集的唯一事实源是
//    `contracts/lemeng.retail_order_line.json`，管线投影由 `gen-data-projection.mjs` 按它重写。
//    本生成器若自带一份投影 = 造出**第二份手写列清单**（#458/#461 治的就是这个病）。
//    读 `.window.json` 则投影**永远同源**：那边被生成器重写，这边跟着走。
//
// ⚠️ **页数上限即容量哨兵**：第 N 页**同时**喂 `merge` 与 `guard`（`ctl.die` + `condition: has-rows`）
//    ——最后一页仍有数据 = 可能被网关截断 ⇒ **响亮失败**，而不是静默少数据。
//    为什么哨兵不是可选项：网关**越界页返回 `code:0` + 空数组，不带错**（step-0 实测），
//    信封里也**没有 `total`** ⇒ 除了「见到不满一页」没有第二个判据。
//
// ⚠️ **落盘前哨兵：重复粒度键**（#3231，2026-12-16）。N 页是**逐页请求、不是快照**——分页读期间
//    源若有变更（典型：隔日作废把 `order_time` 顶到列表尾），跨页边界的行会被读两遍。
//    2026-12-14 真机：08:50 重采 T-1..T-3 时 3120 有 2 张 12-13 的单被作废 ⇒ 天文件里 3 行重复 ⇒
//    `fct_order_event` 粒度断言红了一整天（到次日 08:50 重采才自愈）。
//    判据与 dbt 侧 `assert_fct_order_event_grain_unique` **同一把尺**：行级粒度
//    `(system_book, bizday, order_no, order_detail_num)`。形态 = **违例行 → `ctl.die`(has-rows) →
//    触发边 → sink**：不过就不换旧文件、不写收据、不写封版标记。
//    · 为什么不用 `qa.unique` + `onFail: fail`：两者都是引擎原生件（2026-12-16 在生产同版引擎的
//      一次性工作区里都实测过）。`qa.unique` 是懒执行，失败在 **sink 拉数时**才浮出
//      （阶段表里 `uniq ok` / `snk error`）；本形态下 sink **根本不启动**（阶段表里没有 snk），
//      且报错能点名重复键的个数。
//    · 这条哨兵**只抓重复，抓不到缺行**——信封里没有 `total`（见上一条），缺行要有对照真值才能判，
//      留在 #3231 另议。
//    · `summ` / `msrc` 的主输入仍是 `gate`，但它们各有一条来自 `ordered` 的触发边，而 `ordered` 排在
//      `sink` 之后 ⇒ 哨兵一响，收据与封版标记都到不了（一次性工作区实测：阶段表里只有源、违例行、哨兵）。
//
// ⚠️ **落盘前哨兵②：新 ⊇ 旧**（#3235，2026-12-16，只在 recollect 变体）。重采是**唯一会覆盖一份完好旧文件**的动作，
//    而「完整」在这套约束下（源可变 / 无快照 / 信封无 total / 网关无计数接口）只有一个现成的独立真值：**上一版**。
//    形态：prev（src.minio 读旧天文件，与 sink 的 key 同一个对象）→ prevkeys（旧键，origin=old）、
//    gate → newkeys（新键，origin=new）→ kmerge（ctl.merge 两路）→ missing（旧键在新里找不到）→ missdie（ctl.die has-rows）
//    → 触发边 → sink。哨兵一响：不换旧文件、不写收据、不写封版标记（与哨兵①同构）。
//    · 为什么是独立的 recollect 变体、不给 day.json 直接加：00:01 封版时旧天文件还不存在，而 `src.minio` 读不存在的
//      对象（精确 key 或 glob 空匹配）是 **404 失败**；`src.filelist` 只认本地路径；`ctl.try` 是失败后的清理回退，不吞错
//      ⇒ 一份管线里做不到「旧文件存在才读」（2026-12-16 生产 console 一次性探针实测：存在的天文件 9,447 行读得出，
//        不存在的 key ⇒ `src` 阶段 HTTP 404 失败；注意一次性工作区里读不了加密凭据，那里的 404 是假象）。
//    · 代价（显式接受）：封版失败过的日子没有旧天文件 ⇒ 那几天的重采会 404 响亮失败（windows.l1 有失败告警），
//      人工用 plain 变体（lemeng.retail.day.backfill）补那一天即恢复。32 天里 3120 发生过 1 次。
//    · 依据（两个账套 × 32 个营业日的 sink 行数）：封版→T-1 重采、T-1→T-2 重采行数**从不减少** ⇒ 观测窗口内没有
//      「合法删除」打破包含关系（只凭行数单调，键级未验——旧版本不保留）。
//    · 接不住的：封版那一次本身的缺行（那时没有上一版）；要接只能「读两遍对比」（网关请求 ×2），登记不动。
//
// ⚠️ **哨兵②的判据读不到「没被物化的远程惰性源」——`prevkeys` 必须自己建 TABLE**（#3265，2026-12-16 生产 console
//    负向探针实测）。#3260 上线当晚：旧天文件 9,447 个键、新数据只给 1 个键，run 照样 `ok`、`missdie: ok`。
//    机理（同版引擎，用 duckdb 包装脚本实录每次下发的 SQL）：
//    ① `ctl.die`(has-rows) 的判据是一条**裸计数**——单起一个 duckdb 进程跑 `SELECT count(*) FROM "<上游>"`，
//       这批语句**不带连接的会话设置**（S3 的 endpoint / region / 凭据只在「建视图 / sink」那两批里）；
//    ② 上游链上只要有一个「读远程对象的 VIEW」（`src.minio` 默认就是），这条计数就读不出来，
//       而引擎**把读不出来当 0 行** ⇒ 放行（fail-open）；阶段表里那几个节点 `rows=None`，每步还多耗 1~2 秒。
//    修法：`prevkeys` 用 `pureSql` 自己 `CREATE OR REPLACE TABLE`（先例：`lemeng.recon.preagg` 的 `pday`——生产阶段表里
//    它后面的 `pguard` 判得出行数）。远程读取于是发生在**失败会让 run 失败**的阶段里，判据读的是本地表。
//    不靠「给源节点多挂一个消费方、让引擎自动建 TABLE」：那是引擎的内部启发式（被消费两次以上才建表），
//    哪天变了又是静默失效；`pureSql` 建表若不成立，下游绑定不到表、当场报错。
//    · 哨兵①（`dupdie`）与容量哨兵（`guard`）不受影响：它们的上游是本地阶段（契约闸 / REST 页），计数读得到。
//    · **验收看 `runtime.log` 的阶段表**：`kmerge` / `missing` / `missdie` 的 `rows` 必须是数字（`None` = 判据根本没被求值；
//      `prev` 自己是 `None` 属正常——它那条裸计数读不到远程视图，无害）。每次升级 duckle 后都要重跑负向探针
//      （新数据只给 1 个键，run 必须失败）。
//    · 为什么当初没验出来：一次性工作区的端到端验证把 `prev` 换成了本地 parquet——本地文件不依赖会话设置，
//      恰好绕开这个失效模式。**本地 e2e 过 ≠ 生产会拦**，哨兵类改动必须在生产 console 做负向探针。
//
// ⚠️ **每条入 `ctl.merge` 的边必须用 `targetHandle: main_1..main_N`**（逐路一个）。
//    全部挂 `main` 会被验证器判「N 路进一个端口、只读一路」，**其余静默丢弃**
//    （2026-10-20 实测：50 路挂 `main` ⇒ 该报错；现有 12 路管线逐路 main_N ⇒ 正常）。
//    这也是 `check-data-contract.mjs` 规则 ④ 唯一认的汇流点——用别的汇流件会让
//    「申报面」检查**静默逃检**。
//
// 产出后必须：`duckle validate` 过 → 才许提交（口径：仓内文件 = 引擎验过的）。
import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'

/** @param {string} flag */
function argOf(flag) {
  const i = process.argv.indexOf(flag)
  return i === -1 || i + 1 >= process.argv.length ? null : process.argv[i + 1]
}

const SRC_REL = 'deploy/duckle/console/pipelines/lemeng.retail_order_line.window.json'
const DEFAULT_OUT = 'deploy/duckle/console/pipelines/lemeng.retail_order_line.day.json'
// `--out` 换名 = 派生高容量变体（#1168）：`*.hp`（high pages）与 `*.day` 同构，只多页。
// 管线名必须等于文件 stem（#531 门禁），故 name 随 out 走。
const PARENT_REL = 'deploy/duckle/console/pipelines/lemeng.retail.day.backfill.json'
const PARENT_HP_REL = 'deploy/duckle/console/pipelines/lemeng.retail.day.backfill.hp.json'
// 重采变体（#3235，2026-12-16）：与 day 同构，多一段落盘前哨兵②「新 ⊇ 旧」——旧天文件（上一版）的粒度键
// 必须全部出现在本次重采结果里，否则不换旧文件。只有重采有「上一版」可当真值：00:01 封版时还没有旧文件。
const RECOLLECT_OUT = 'deploy/duckle/console/pipelines/lemeng.retail_order_line.day.recollect.json'
const WINDOWS_PARENT_REL = 'deploy/duckle/console/pipelines/lemeng.retail.windows.l1.json'

const pages = Number(argOf('--pages') ?? 96)
if (!Number.isInteger(pages) || pages < 2) {
  console.error('--pages 必须是 ≥2 的整数（最后一页被哨兵占用）')
  process.exit(2)
}
const out = argOf('--out') ?? DEFAULT_OUT
// `--prior-check` 只配合 `--out` 用：把带哨兵②的变体写到指定路径（默认那两份产出不受它影响）。
const priorCheckFlag = process.argv.includes('--prior-check')

const src = JSON.parse(readFileSync(SRC_REL, 'utf8'))
/** @param {string} id */
const nodeOf = (id) => src.nodes.find((/** @type {any} */ n) => n.id === id)
const p1 = nodeOf('p1')
const flatten = nodeOf('flatten')
const gate = nodeOf('gate')
const sink = nodeOf('sink')
const summ = nodeOf('summ')
const guard = nodeOf('guard')
for (const [id, n] of Object.entries({ p1, flatten, gate, sink, summ, guard })) {
  if (!n) {
    console.error(`${SRC_REL} 里找不到节点 ${id}——上游被改过，生成器要跟着改`)
    process.exit(2)
  }
}

/**
 * 产出一份 day 形子管线。
 * @param {string} out 输出路径（管线名 = 文件 stem，#531 门禁）
 * @param {number} pageCount 页节点数（最后一页被容量哨兵占用）
 * @param {boolean} priorCheck 是否带落盘前哨兵②「新 ⊇ 旧」（recollect 变体）
 */
function generate(out, pageCount, priorCheck) {
  // ① 整天窗口：把窗口占位符换成整天字面量（页数 ② 在下面逐路填）
  /** @type {string} */
  const pageBody = String(p1.data.properties.body)
    .replaceAll('"${ITER_ITEM_HOUR_FROM}"', '"00:00:00"')
    .replaceAll('"${ITER_ITEM_HOUR_TO}"', '"23:59:59"')
  if (pageBody.includes('ITER_ITEM_HOUR')) {
    console.error('body 里仍残留 ITER_ITEM_HOUR 占位符——.window.json 的 body 形态变过，生成器要跟着改')
    process.exit(2)
  }

  /** @type {any[]} */
  const nodes = []
  /** @type {any[]} */
  const edges = []

  for (let i = 1; i <= pageCount; i += 1) {
    nodes.push({
      id: `p${i}`,
      type: 'source',
      position: { x: 0, y: (i - 1) * 40 },
      data: {
        label: `page ${i}`,
        componentId: 'src.rest',
        // schema 逐字沿用 .window.json：空响应时引擎**按申报构造关系**，缺一个字段就空页 Binder Error
        schema: p1.data.schema,
        properties: { ...p1.data.properties, body: pageBody.replace('"page_number": 1', `"page_number": ${i}`) },
      },
    })
    edges.push({
      id: `e_p${i}`,
      source: `p${i}`,
      target: 'merge',
      sourceHandle: 'main',
      targetHandle: `main_${i}`,
      data: { connectionType: 'main' },
    })
  }
  // 哨兵：最后一页**同时**喂 merge 与 guard（与 .window.json 同形）
  edges.push({
    id: `e_p${pageCount}_guard`,
    source: `p${pageCount}`,
    target: 'guard',
    sourceHandle: 'main',
    targetHandle: 'main',
    data: { connectionType: 'main' },
  })

  const shift = (nodes.length + 1) * 40
  nodes.push(
    {
      id: 'merge',
      type: 'transform',
      position: { x: 320, y: 0 },
      data: { label: `merge pages 1-${pageCount}`, componentId: 'ctl.merge', properties: {} },
    },
    {
      id: 'guard',
      type: 'control',
      position: { x: 320, y: shift },
      data: {
        label: 'last-page guard (capacity truncation)',
        componentId: 'ctl.die',
        properties: {
          condition: guard.data.properties.condition,
          message:
            `lemeng retail_order_line **整天重采**容量截断：第 ${pageCount} 页仍有 {rows} 行` +
            `（system_book=\${ITER_ITEM_SYSTEM_BOOK} bizday=\${ITER_ITEM_BIZDAY} 00:00:00~23:59:59）` +
            `——这一天超过 ${pageCount} 页上限，提高 --pages 重跑本生成器`,
        },
      },
    },
    { id: 'flatten', type: 'transform', position: { x: 560, y: 0 }, data: { ...flatten.data } },
    { id: 'gate', type: 'transform', position: { x: 800, y: 0 }, data: { ...gate.data } },
    // ── 落盘前哨兵：重复粒度键（#3231；形态与取舍见文件头注）────────────────────────────
    // 主输入取 **gate 之后**的行（契约闸先拦空键），判据与 dbt 侧 assert_fct_order_event_grain_unique 同尺。
    {
      id: 'dup',
      type: 'transform',
      position: { x: 800, y: 180 },
      data: {
        label: '重复粒度键（落盘前哨兵）',
        componentId: 'code.sql',
        properties: {
          sql: [
            'SELECT system_book, bizday, order_no, order_detail_num, count(*) AS rows_in_grain',
            'FROM input',
            'GROUP BY 1, 2, 3, 4',
            'HAVING count(*) > 1',
          ].join('\n'),
        },
      },
    },
    {
      id: 'dupdie',
      type: 'control',
      position: { x: 1040, y: 180 },
      data: {
        label: 'dup guard (grain keys must be unique)',
        componentId: 'ctl.die',
        properties: {
          condition: 'has-rows',
          message:
            'lemeng retail_order_line **整天重采**粒度键重复 {rows} 个' +
            '（system_book=${ITER_ITEM_SYSTEM_BOOK} bizday=${ITER_ITEM_BIZDAY}）' +
            '——分页读取期间源在变（#3231），本次不换旧文件、不写封版标记；等下一轮重采或手动重跑',
        },
      },
    },
    {
      id: 'sink',
      type: 'sink',
      position: { x: 1040, y: 0 },
      data: {
        ...sink.data,
        properties: {
          ...sink.data.properties,
          // ③ 天文件：去掉 /hour=…/，hour 落回文件体（契约列里有它，见 §5.3）
          key: 'lemeng/retail_order_line/_DAY_DATA/system_book=${ITER_ITEM_SYSTEM_BOOK}/bizday=${ITER_ITEM_BIZDAY}/all.parquet',
        },
      },
    },
    { id: 'ordered', type: 'control', position: { x: 1280, y: 0 }, data: { ...nodeOf('ordered').data } },
    {
      id: 'summ',
      type: 'transform',
      position: { x: 1520, y: 0 },
      data: {
        ...summ.data,
        properties: {
          // 保列形与 .window.json 的收据一致（父管线读它判缺口），hour 位填 '-'（整天重采无小时）
          sql: String(summ.data.properties.sql).replaceAll("'${ITER_ITEM_HOUR}' AS hour,", "'-' AS hour,"),
        },
      },
    },
    {
      id: 'receipt',
      type: 'sink',
      position: { x: 1760, y: 0 },
      data: {
        ...nodeOf('receipt').data,
        properties: { path: '/workspace/logs/retail-windows/${ITER_ITEM_BIZDAY}.csv', mode: 'overwrite' },
      },
    },
    // ── 封版标记（`_DAILY/<book>-<bizday>.parquet` + `data.lemeng_daily_sealed`）──────────
    // `_DAILY/` 标记仍是**封版事实源**；同一条 `msrc` 行同时 upsert 到仓内表
    // `data.lemeng_daily_sealed`，读侧判定改读该表（#1872：1,541 个小文件 glob 会 >110s 且打崩 pg_duckdb）。
    // 表由 DDL 预建（`deploy/duckle/console/lemeng_daily_sealed.ddl.sql`），upsert 不建表。
    // ⚠️ 必须在**天文件落盘之后**才写：`ordered`（ctl.anchor）→ 本节点是 **trigger** 边，
    //    与收据 `summ` 同一手法。写早了会让读侧去排除一片还不存在/没写完的小时文件。
    // ⚠️ 标记**不能落进 `system_book=*/**/*.parquet` 射程**：这里放表根 `_DAILY/`，
    //    与 `_SCHEMA/` 同一理由（落了就会被当数据文件读进来）。
    {
      id: 'msrc',
      type: 'transform',
      position: { x: 1520, y: 260 },
      data: {
        label: '封版标记行（1 行：本账套 × 本日）',
        componentId: 'code.sql',
        properties: {
          // 不读 input 的行：即便当天 0 行也要写标记（天文件已落盘，只是空）
          sql: "SELECT '${ITER_ITEM_SYSTEM_BOOK}' AS system_book, CAST('${ITER_ITEM_BIZDAY}' AS DATE) AS bizday",
        },
      },
    },
    {
      id: 'msink',
      type: 'sink',
      position: { x: 1760, y: 260 },
      data: {
        label: '封版标记 → _DAILY/',
        componentId: 'snk.minio',
        properties: {
          ...sink.data.properties,
          key: 'lemeng/retail_order_line/_DAILY/${ITER_ITEM_SYSTEM_BOOK}-${ITER_ITEM_BIZDAY}.parquet',
        },
      },
    },
    {
      id: 'mst',
      type: 'sink',
      position: { x: 1760, y: 380 },
      data: {
        label: '封版标记 → data.lemeng_daily_sealed',
        componentId: 'snk.postgres',
        properties: {
          // 连接走 workspace 的 saved connection（同 W2 profiler 先例，不内联密钥）。
          connectionRef: 'pgduck',
          schemaName: 'data',
          tableName: 'lemeng_daily_sealed',
          mode: 'upsert',
          conflictColumns: ['system_book', 'bizday'],
          connectTimeout: 30,
        },
      },
    },
  )

  // ── 落盘前哨兵②：新 ⊇ 旧（#3235；只在 recollect 变体）──────────────────────────────
  // 旧天文件与下面 sink 的 key 是同一个对象：prev 在 sink 之前读（missdie → sink 是触发边），
  // 读到的一定是**上一版**。键的尺子与哨兵①、dbt 侧 assert_fct_order_event_grain_unique 同一把。
  if (priorCheck) {
    nodes.push(
      {
        id: 'prev',
        type: 'source',
        position: { x: 0, y: shift + 80 },
        data: {
          label: '旧天文件（上一版）',
          componentId: 'src.minio',
          // 凭据与 bucket 跟 sink 同源（.window.json 的 sink），不另写一份
          properties: {
            connectionRef: sink.data.properties.connectionRef,
            bucket: sink.data.properties.bucket,
            key: 'lemeng/retail_order_line/_DAY_DATA/system_book=${ITER_ITEM_SYSTEM_BOOK}/bizday=${ITER_ITEM_BIZDAY}/all.parquet',
            glob: false,
            format: 'parquet',
          },
        },
      },
      // 物化锚（文件头注「哨兵②的判据读不到没被物化的远程惰性源」，#3265）：普通 code.sql 是视图，
      // missdie 的裸计数读不到 ⇒ 静默放行。这里用 pureSql 自己建 TABLE，远程读取落在「失败即 run 失败」的阶段里。
      // 写法照 lemeng.recon.preagg 的 pday：表名 = 节点 id（下游按节点 id 引用它），pureSql 不包 `input`。
      {
        id: 'prevkeys',
        type: 'transform',
        position: { x: 560, y: 420 },
        data: {
          label: '旧天文件的粒度键（显式物化成 TABLE）',
          componentId: 'code.sql',
          properties: {
            pureSql: true,
            sql: [
              'CREATE OR REPLACE TABLE "prevkeys" AS',
              'SELECT',
              '  CAST(system_book AS VARCHAR) AS system_book,',
              '  CAST(bizday AS DATE) AS bizday,',
              '  CAST(order_no AS VARCHAR) AS order_no,',
              '  CAST(order_detail_num AS VARCHAR) AS order_detail_num,',
              "  'old' AS origin",
              'FROM "prev"',
            ].join('\n'),
          },
        },
      },
      {
        id: 'newkeys',
        type: 'transform',
        position: { x: 560, y: 560 },
        data: {
          label: '本次重采的粒度键',
          componentId: 'code.sql',
          properties: {
            sql: [
              'SELECT',
              '  CAST(system_book AS VARCHAR) AS system_book,',
              '  CAST(bizday AS DATE) AS bizday,',
              '  CAST(order_no AS VARCHAR) AS order_no,',
              '  CAST(order_detail_num AS VARCHAR) AS order_detail_num,',
              "  'new' AS origin",
              'FROM input',
            ].join('\n'),
          },
        },
      },
      {
        id: 'kmerge',
        type: 'transform',
        position: { x: 800, y: 420 },
        data: { label: 'merge 旧键 + 新键', componentId: 'ctl.merge', properties: {} },
      },
      {
        id: 'missing',
        type: 'transform',
        position: { x: 1040, y: 420 },
        data: {
          label: '旧键在新里找不到（落盘前哨兵②）',
          componentId: 'code.sql',
          properties: {
            sql: [
              'SELECT o.system_book, o.bizday, o.order_no, o.order_detail_num',
              'FROM input o',
              "WHERE o.origin = 'old'",
              '  AND NOT EXISTS (',
              '    SELECT 1 FROM input n',
              "    WHERE n.origin = 'new'",
              '      AND n.system_book = o.system_book',
              '      AND n.bizday = o.bizday',
              '      AND n.order_no = o.order_no',
              '      AND n.order_detail_num = o.order_detail_num',
              '  )',
            ].join('\n'),
          },
        },
      },
      {
        id: 'missdie',
        type: 'control',
        position: { x: 1040, y: 300 },
        data: {
          label: 'missing guard (new must contain every old grain key)',
          componentId: 'ctl.die',
          properties: {
            condition: 'has-rows',
            message:
              'lemeng retail_order_line **整天重采**丢了 {rows} 个旧粒度键' +
              '（system_book=${ITER_ITEM_SYSTEM_BOOK} bizday=${ITER_ITEM_BIZDAY}）' +
              '——重采结果不含上一版天文件的全部键（分页读取期间源在变，#3235），本次不换旧文件、不写封版标记；' +
              '确属源端合法删除时用 plain 变体（lemeng.retail.day.backfill）手动重采该日',
          },
        },
      },
    )
  }

  const wire =
  (/** @type {string} */ source, /** @type {string} */ target) =>
    edges.push({
      id: `e_${source}_${target}`,
      source,
      target,
      sourceHandle: 'main',
      targetHandle: 'main',
      data: { connectionType: 'main' },
    })
  wire('merge', 'flatten')
  wire('flatten', 'gate')
  wire('gate', 'sink')
  // 落盘前哨兵：违例行 → 哨兵；哨兵 → sink 是**排序边**（哨兵不响，sink 才启动）。
  // sink 的数据仍来自 gate（main），多出来的是一条 trigger 入边——与 summ / msrc「main + trigger」同构。
  wire('gate', 'dup')
  wire('dup', 'dupdie')
  edges.push({
    id: 't_dupdie_sink',
    source: 'dupdie',
    target: 'sink',
    sourceHandle: 'main',
    targetHandle: 'main',
    data: { connectionType: 'trigger' },
  })
  // 哨兵②：旧键（prev → prevkeys）与新键（gate → newkeys）在 kmerge 汇合，missing 出「旧键在新里找不到」的行，
  // missdie → sink 同样是**排序边**。sink 此时有一路 main（gate）+ 两路 trigger（dupdie、missdie）。
  if (priorCheck) {
    wire('prev', 'prevkeys')
    edges.push({ id: 'e_prevkeys_kmerge', source: 'prevkeys', target: 'kmerge', sourceHandle: 'main', targetHandle: 'main_1', data: { connectionType: 'main' } })
    wire('gate', 'newkeys')
    edges.push({ id: 'e_newkeys_kmerge', source: 'newkeys', target: 'kmerge', sourceHandle: 'main', targetHandle: 'main_2', data: { connectionType: 'main' } })
    wire('kmerge', 'missing')
    wire('missing', 'missdie')
    edges.push({ id: 't_missdie_sink', source: 'missdie', target: 'sink', sourceHandle: 'main', targetHandle: 'main', data: { connectionType: 'trigger' } })
  }
  wire('gate', 'summ')
  wire('sink', 'ordered')
  wire('summ', 'receipt')
  // 封版标记：数据边来自 gate，**排序边**来自 ordered（先落盘再写标记），与 summ 同构
  wire('gate', 'msrc')
  wire('msrc', 'msink')
  wire('msrc', 'mst')
  // ⚠️ `ordered → summ` 是**排序边、不是数据边**：必须 `connectionType: "trigger"`。
  //    写成 `"main"` 会被验证器判「2 路进一个端口、只读一路」（2026-10-20 实测拦下）。
  //    `ctl.anchor` 的语义是「上游 sink 先落盘，再放行下游」——它是触发关系，不搬数据。
  edges.push({
    id: 't_ordered_summ',
    source: 'ordered',
    target: 'summ',
    sourceHandle: 'main',
    targetHandle: 'main',
    data: { connectionType: 'trigger' },
  })
  edges.push({
    id: 't_ordered_msrc',
    source: 'ordered',
    target: 'msrc',
    sourceHandle: 'main',
    targetHandle: 'main',
    data: { connectionType: 'trigger' },
  })

  // `_note` 由生成器自带（原来手写在 day.json 里，重新生成时被冲掉过一次）：
  // 记录 96 个 src.rest 关闭 checkpoint 的来龙去脉（#975），改这里 = day / day.hp / day.recollect 三个变体一起变。
  const NOTE = [
    'lemeng.retail_order_line 的 **L1 子管线（day 形：日批 / 手工回填用）**。',
    '',
    '①【checkpoint 已关闭（2026-10-21，#975）】96 个 src.rest 由 checkpoint=true 改为 false。理由两条：',
    '   ① 成本无界：复用键 = 配置指纹(url/method/body/responsePath) + 父行，body 含日期 ⇒ 条目只增不命中，',
    '      引擎无保留期 ⇒ 两账套 state/ 累积到 11G，已致数据机 96% 满、一次部署构建 ENOSPC；',
    '   ② 该缓存换不到东西：本管线 96 个源节点 urlTemplate 全空、paginationType=none ⇒ 无扇出可分页可续，',
    '      组件说明里的收益（「扇出死在第 90 万行不用重跑前 90 万」）在此不成立。',
    '   同族对照：tick 变体本就是 false，与 window 形的 12 个源节点**除 checkpoint 外逐字段相同**（差异 0）。',
    '   代价：重跑重抓（这正是 #528 想要的语义——裸回填不再重放冻结快照）。依据 issue #975。',
    '',
    '②【保留不动】96 页节点 + guard + merge + flatten + qa.contract gate + sink 分区写进 key（不开 partitionBy）。',
    '',
    '③【落盘前哨兵：重复粒度键（#3231，2026-12-16）】gate → dup（违例行）→ dupdie（ctl.die has-rows）→ 触发边 → sink。',
    '   页是逐页请求、不是快照：分页读期间源有变更（典型：隔日作废把 order_time 顶到列表尾），跨页边界的行会被读两遍。',
    '   2026-12-14 真机：08:50 重采时 3120 有 2 张 12-13 的单被作废 ⇒ 天文件 3 行重复 ⇒ fct_order_event 粒度断言红了一整天。',
    '   哨兵一响：不换旧文件、不写收据、不写封版标记（sink 不启动 ⇒ ordered 之后的一切都到不了）。',
    '   只抓重复；缺行要有对照真值才能判（信封没有 total、网关没有计数接口）——重采变体 day.recollect 另有哨兵②「新 ⊇ 旧」，以上一版天文件为真值。',
    '   为什么不是 qa.unique + onFail=fail：那个是懒执行，失败在 sink 拉数时才浮出；本形态 sink 根本不启动。',
    '   同版引擎一次性工作区实测（2026-12-16）：有重复 ⇒ rc=1、阶段表里只有源/违例行/哨兵、旧文件原样；无重复 ⇒ 全绿。',
  ]
  if (priorCheck) {
    NOTE.push(
      '',
      '④【落盘前哨兵②：新 ⊇ 旧（#3235，2026-12-16，仅本 recollect 变体）】',
      '   prev（src.minio 读旧天文件）→ prevkeys（origin=old）；gate → newkeys（origin=new）；两路进 kmerge（ctl.merge）→',
      '   missing（旧键在新里找不到）→ missdie（ctl.die has-rows）→ 触发边 → sink。哨兵一响：不换旧文件、不写收据、不写封版标记。',
      '   为什么单独一个变体：00:01 封版（close.l1 → day.json）时还没有旧天文件，src.minio 读不存在的对象是 404 失败，',
      '   一份管线里做不到「存在才读」。本变体只由 lemeng.retail.windows.l1（08:50 重采 T-1..T-3）驱动。',
      '   代价：封版失败过的日子没有旧天文件 ⇒ 那几天的重采 404 响亮失败，人工用 lemeng.retail.day.backfill（plain）补那一天。',
      '   依据：两账套 × 32 个营业日的 sink 行数，封版→T-1 重采、T-1→T-2 重采从不减少（观测窗口内没有合法删除打破包含关系）。',
      '   接不住：封版那一次本身的缺行（没有上一版可对）。',
      '   prevkeys 用 pureSql 自己 CREATE OR REPLACE TABLE（物化锚，#3265，2026-12-16 生产负向探针）：ctl.die 的判据是一条裸计数、',
      '   不带连接的会话设置，读「读远程对象的 VIEW」（src.minio 的 prev 默认就是）会失败并被引擎当成 0 行 ⇒ 哨兵静默放行',
      '   （#3260 上线当晚生产里就是哑的）。把 prevkeys 改回普通 code.sql（视图）哨兵②立即失效。',
      '   验收看 runtime.log 阶段表：kmerge / missing / missdie 的 rows 必须是数字，None = 判据没被求值（prev 自己是 None 属正常）。',
    )
  }
  writeFileSync(out, JSON.stringify({ name: basename(out, '.json'), nodes, edges, _note: NOTE }, null, 1) + '\n')
  console.log(`gen-retail-day-pipeline: 写入 ${out}（${pageCount} 页 + ${nodes.length - pageCount} 个结构节点，${edges.length} 条边）`)


}

// ── 驱动 ───────────────────────────────────────────────────────────────────────
// 默认（不带 --out）一次产出两份，并让重采父管线指向带哨兵②的那份：
//   · day.json（plain）：00:01 封版（lemeng.retail.close.l1）与手工回填父管线用——那时没有旧天文件，
//     也是「封版失败过的日子」的人工兜底通道；
//   · day.recollect.json：08:50 重采（lemeng.retail.windows.l1）用。
// 带 --out = 派生变体（hp 高容量，plain 形），行为与以前一致。
if (out === DEFAULT_OUT && !priorCheckFlag) {
  generate(DEFAULT_OUT, pages, false)
  generate(RECOLLECT_OUT, pages, true)
  // 重采父管线：foreach 的 pipelineRef 指向 recollect 子管线（与 hp 回写同一个手法——改了子管线引用要重跑本生成器）。
  const windows = JSON.parse(readFileSync(WINDOWS_PARENT_REL, 'utf8'))
  /** @type {number} */
  let refs = 0
  for (const n of windows.nodes) {
    const p = n?.data?.properties
    if (p && typeof p.pipelineRef === 'string' && /lemeng\.retail_order_line\.day(\.recollect)?\.json$/.test(p.pipelineRef)) {
      p.pipelineRef = '${workspace}/pipelines/' + basename(RECOLLECT_OUT)
      refs += 1
    }
  }
  if (refs === 0) {
    console.error('重采父管线里找不到 day 子管线引用——父管线形态变过，生成器要跟着改')
    process.exit(2)
  }
  writeFileSync(WINDOWS_PARENT_REL, JSON.stringify(windows, null, 1) + '\n')
  console.log(`gen-retail-day-pipeline: 写入 ${WINDOWS_PARENT_REL}（pipelineRef → ${basename(RECOLLECT_OUT)}）`)
} else {
    generate(out, pages, priorCheckFlag)
    // ── hp 变体的回填父管线：唯一差异 = foreach 的 pipelineRef 指向 hp 子管线 ─────────────
    // （排班表里没有它——EXEMPT_GLOBAL 登记「容量溢出日手动用」；改回填父管线时重跑本生成器同步。）
    if (basename(out, '.json').endsWith('.hp') && !priorCheckFlag) {
      const parent = JSON.parse(readFileSync(PARENT_REL, 'utf8'))
      /** @type {number} */
      let refs = 0
      for (const n of parent.nodes) {
        const p = n?.data?.properties
        if (p && typeof p.pipelineRef === 'string' && p.pipelineRef.includes('lemeng.retail_order_line.day.json')) {
          p.pipelineRef = p.pipelineRef.replace('lemeng.retail_order_line.day.json', `${basename(out, '.json')}.json`)
          refs += 1
        }
      }
      if (refs === 0) {
        console.error('回填父管线里找不到 day 子管线引用——父管线形态变过，生成器要跟着改')
        process.exit(2)
      }
      parent.name = basename(PARENT_HP_REL, '.json')
      writeFileSync(PARENT_HP_REL, JSON.stringify(parent, null, 1) + '\n')
      console.log(`gen-retail-day-pipeline: 写入 ${PARENT_HP_REL}（pipelineRef → ${basename(out, '.json')}.json）`)
    }
}
