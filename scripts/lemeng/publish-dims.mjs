// publish-dims.mjs — 把数据面 warehouse 的 staging 维表**发布**成平台 PG 的 `data.dim_*`
// 租户视图（ADR 2026-10-07 跨模块数据消费契约，形状②；口径①人裁 2026-10-07：方案 C；
// issue #476）。
//
// 为什么是这个形状（裁决记录，别回退）：
//   业务模块（售后）消费维表走「owner 发布的带版本快照」，**不走**直连 warehouse、
//   **不走**跨模块实时 API（判定三问：售后营业关键流容得下 T+1 维表，容不下实时依赖
//   问数链可用性；46 万商品搜索查本地发布表远优于跨模块分页；零新机制——不需要模块服务身份）。
//   消费方对发布表**只读**（lint B1 白名单 `data.dim_` 只开 from/join）。
//
// ⚠️ 门店维（#3321，2026-12-22）：两账套门店**互不重合**，但各自编码会撞名（如 `永仁01`
//   同时属于 3120 与 64188 的两家不同门店）。旧口径「跨账套按 code 去重」会折叠 64188 门店
//   ⇒ 发布键改为 `source_book || ':' || 源编码`（稳定、跨账套唯一），`branch_code` 保留源编码；
//   两账套全量发布，不再跨账套 distinct。取价面/价目表的 store_code 同用该键。
//   商品维（dim_item）仍按 code 跨账套去重（本次不涉及）；branch 与 item 的 snapshot
//   **各自独立**（两个 dim 批次节奏不同，首跑实测踩过：UNION 合并 scope 会让 item 恒 0 行）
//   ——两表各自取各自的 max(snapshot)。
//
// 事实源与流向：
//   `DATA_WAREHOUSE_URL`（pg_duckdb staging，stg_lemeng_branch / stg_lemeng_item / stg_lemeng_item_price / stg_lemeng_transfer_out / stg_lemeng_wholesale_out / stg_lemeng_client）
//     → 裁剪（列集 = data 模块定的发布契约，见 009/011/064 迁移）；门店维按账套内编码造唯一键
//     → `DATABASE_URL`（平台 PG data.dim_branch / data.dim_item / data.dim_item_price / data.dim_transfer_out / data.dim_wholesale_out / data.dim_settlement_order_line，事务内整批替换）。
//
// 幂等（job 每天重跑）：每张表按 org **delete 后整批 insert**——重跑同一份 staging ⇒
//   行集不变（验收判据：行数不变，不是「没报错」）。
//
// 跑法（与 sync-data-semantics 同形态——平台 server 容器里，两个连接都在手）：
//   docker exec -w /app openship-platform-core-shanhai-server node_modules/.bin/tsx \
//     scripts/lemeng/publish-dims.mjs
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const SCRIPT_NAME = 'publish-dims'

/** @param {string} varName */
function requireEnv(varName) {
  const v = process.env[varName]
  if (typeof v !== 'string' || v.trim() === '') {
    throw new Error(`缺少必填环境变量 ${varName}（读 staging 与写发布表各需一个连接）`)
  }
  return v
}

/**
 * 读湖查询的重试包装：**只对 ETag 竞态**重试。
 *
 * 为什么必须有（2026-11-18 run 7888 实测）：本脚本按全史聚合，而 L0 白天每小时重采 T-1
 * （`branch.expense` :32、`transfer.*` :36/:42 …）。DuckDB 读到一半发现对象被改写就报
 * `ETag on reading file ... this likely means the remote file has changed` 并整条查询失败。
 * **不能用** `unsafe_disable_etag_checks`——那会读到撕裂的 parquet（金额口径绝不能容忍）。
 * 采集写完（分钟级）后重试即可；重试用尽仍失败就如实报错。
 * @param {{ query: (sql: string, params?: unknown[]) => Promise<any> }} client
 * @param {string} sql
 * @param {string} label 日志用
 */
async function queryWithEtagRetry(client, sql, label) {
  const delaysMs = [20000, 60000, 120000]
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await client.query(sql)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/ETag on reading file/i.test(msg) || attempt >= delaysMs.length) throw err
      console.error(`${SCRIPT_NAME}: ${label} 撞到正在改写的湖文件（ETag 变化），`
        + `${delaysMs[attempt] / 1000}s 后重试（${attempt + 1}/${delaysMs.length}）`)
      await new Promise((r) => setTimeout(r, delaysMs[attempt]))
    }
  }
}

/**
 * 月份序列（`YYYY-MM-01`，含首尾）。用于把全史聚合拆成按月块（#2468）：单条全史聚合
 * 会把 pg_duckdb 的内存打到上限、连接被服务端掐断（`Connection terminated unexpectedly`）。
 * @param {{ query: (sql: string) => Promise<{ rows: any[] }> }} client
 * @param {string} relation
 * @returns {Promise<string[]>}
 */
async function monthList(client, relation) {
  // ⚠️ 这个 client 连的是 **pg_duckdb**（staging 关系在 DuckDB 侧），**没有** `to_char`：
  //    `Catalog Error: Scalar Function with name to_char does not exist`（2026-11-18 实测，
  //    publish-dims 自 11-14 起每天失败都卡在这一句）。用引擎无关的 `cast(... as varchar)`
  //    取 `YYYY-MM-DD`，月份在 JS 侧切。
  const { rows } = await queryWithEtagRetry(
    client,
    `select cast(min(bizday) as varchar) as lo, cast(max(bizday) as varchar) as hi from ${relation}`,
    `monthList(${relation})`,
  )
  const lo = typeof rows[0]?.lo === 'string' ? rows[0].lo.slice(0, 7) : undefined
  const hi = typeof rows[0]?.hi === 'string' ? rows[0].hi.slice(0, 7) : undefined
  if (!lo || !hi) return []
  const out = []
  let [y, m] = lo.split('-').map(Number)
  const [hy, hm] = hi.split('-').map(Number)
  while (y < hy || (y === hy && m <= hm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}-01`)
    m += 1
    if (m > 12) { m = 1; y += 1 }
  }
  return out
}

/**
 * 按月的 `bizday` 下界/上界条件（供各块 SELECT 拼进 WHERE）。
 *
 * ⚠️ 用**字面量**而不是 `$1::date` 绑定参数：这条 SELECT 要过 pg_duckdb 的 DuckDB 规划器，
 *    带参数的预编译语句会以 `Not implemented Error: Could not convert DuckDB type: UNKNOWN
 *    to Postgres type` 在 CreatePlan 阶段失败（2026-11-18 实测，publish-dims 自 11-14 起
 *    每天失败的另一半原因）。月份来自本脚本自己的 `monthList()`（min/max bizday 切出来的
 *    `YYYY-MM-01`），不是外部输入，拼字面量没有注入面。
 * @param {string} alias
 * @param {string} month `YYYY-MM-01`
 */
function monthBoundSql(alias, month) {
  const [y, m] = month.split('-').map(Number)
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
  return `and ${alias}.bizday >= date '${month}' and ${alias}.bizday < date '${next}'`
}

/**
 * 对照表值的白名单（与门店/客户编码的发布契约同形：字母/数字/_/-/:，1–64 位，中文合法）。
 * 门店维发布键是 `账套:源编码`（#3321），普通对照的 store_code 可以是这种键，故允许 `:`。
 * 取价面查询把对照表**内联成 SQL 字面量**（见 `buildFaceSql` 头注：pg_duckdb 不吃绑定参数）
 * ⇒ 这条白名单就是注入面：用白名单而不是转义，过不了的值让发布停下来，不静默丢。
 */
const OVERRIDE_VALUE_RE = /^[\p{L}\p{N}_:-]{1,64}$/u

/**
 * 门店维发布查询（#3321）：两账套门店全量发布，**不再按裸 code 跨账套去重**。
 * `code` = `system_book || ':' || 源编码`（跨账套唯一），`branch_code` = 源编码。
 * 同账套内按 code 去重只为幂等兜底（enable 优先），不跨账套折叠。
 * @returns {string}
 */
export function buildBranchPublishSql() {
  return `select distinct on (org, system_book, code)
                org,
                system_book || ':' || code as code,
                code as branch_code,
                name, enable, address, phone, region_id, province, city, district, system_book
           from staging.stg_lemeng_branch
          where snapshot = $1::date
          order by org, system_book, code, enable desc nulls last`
}

/**
 * 构造 dim_settlement_order_line 的取价面查询（一次取全含未映射行，拆分在 JS 侧做）。
 *
 * ⚠️ `union all` 按**列位置**对齐 ⇒ MO / WO 两分支的 SELECT 列序必须逐位一致。
 *    2026-12-02 #3009 加 lot_no/item_unit 时 WO 把新列插在 line_key 之前 ⇒ WO 行整体错位，
 *    line_key 取到单位（如「个」）⇒ 同单同商品多行撞主键 dim_settlement_order_line_pkey，
 *    发布事务回滚（#3022 / PR #3023）。改列时两分支一起改，publish-dims.test.ts 的列对齐
 *    回归用例会兜底。
 *
 * ⚠️ **整条 SQL 不许出现绑定参数**（`$1` / `$2` …）：它要过 pg_duckdb 的 DuckDB 规划器，带参数的
 *    查询在 CreatePlan 阶段报 `Not implemented Error: Could not convert DuckDB type: UNKNOWN to
 *    Postgres type`。2026-12-18 生产实测（run 92274）：对照表 `data.client_store_override` 第一次
 *    有了行，旧实现走 `unnest($1::text[], $2::text[])` + 绑定参数 ⇒ 取价面整步失败、发布 exit 1。
 *    此前对照表恒空（走无参的恒假 join），这条分支从未在生产跑通过——「CI 绿」证不了它，
 *    CI 的库是普通 PG。现在对照表一律**内联成字面量 VALUES**；对照值过白名单才拼，否则抛。
 * @param {{ overrides?: { clientFid: string, storeCode: string }[] }} opts 平台库对照表的行
 * @returns {string}
 */
export function buildFaceSql({ overrides = [] }) {
  const hasOverride = overrides.length > 0
  if (hasOverride) {
    for (const o of overrides) {
      if (!OVERRIDE_VALUE_RE.test(o.clientFid) || !OVERRIDE_VALUE_RE.test(o.storeCode)) {
        throw new Error(
          `${SCRIPT_NAME}: 对照表的值不合法（只允许字母/数字/_/-/:，1–64 位）：client_fid=${JSON.stringify(o.clientFid)} store_code=${JSON.stringify(o.storeCode)} —— 取价面查询把对照表内联成字面量，过不了白名单的值不拼进 SQL`,
        )
      }
    }
  }
  const ovJoin = hasOverride
    ? `left join (values ${overrides.map((o) => `('${o.clientFid}', '${o.storeCode}')`).join(', ')}) as ov(client_fid, store_code)
             on ov.client_fid = w.client_fid`
    : `left join (select ''::text as client_fid, ''::text as store_code where false) ov
             on ov.client_fid = w.client_fid`
  return `with wo_mapped as (
         select w.org,
                w.client_fid,
                coalesce(ov.store_code,
                  (select b.system_book || ':' || b.code from staging.stg_lemeng_client c
                     join staging.stg_lemeng_branch b
                       on b.name = c.client_name
                      and b.snapshot = (select max(snapshot) from staging.stg_lemeng_branch)
                    where c.client_fid = w.client_fid
                      and c.snapshot = (select max(snapshot) from staging.stg_lemeng_client)
                    order by b.system_book asc limit 1)) as store_code,
                (select b.name from staging.stg_lemeng_client c
                     join staging.stg_lemeng_branch b
                       on b.name = c.client_name
                      and b.snapshot = (select max(snapshot) from staging.stg_lemeng_branch)
                    where c.client_fid = w.client_fid
                      and c.snapshot = (select max(snapshot) from staging.stg_lemeng_client)
                    order by b.system_book asc limit 1) as store_name,
                w.order_no, w.item_code, w.item_name, w.order_detail_num,
                w.quantity, w.money,
                round(w.money / nullif(w.quantity, 0) * 100)::bigint as price_minor,
                w.bizday::text as bizday, w.create_time, w.audit_time, w.lot_number, w.item_unit
           from staging.stg_lemeng_wholesale_out w
           ${ovJoin}
          where w.state_code = 3 and w.money is not null and w.money > 0
            and w.quantity is not null and w.quantity > 0
       )
       select t.org,
              'transfer' as source,
              max(b.system_book || ':' || b.code) as store_code,
              max(t.branch_name) as store_name,
              t.order_no,
              min(t.bizday)::text as order_bizday,
              max(t.create_time) as order_time,
              -- 出库时间（2026-12-18，#3307）：口径人裁 = 源单**审核时间**（审核即出库），不是制单时间。
              -- 一单内各行同值，max 与 order_time 同形态（只是取一个）。
              max(t.audit_time) as order_out_time,
              t.item_code,
              max(t.item_name) as item_name,
              -- 批次号（2026-12-17，行粒度 = 原单批次行）：一个批次一行（对齐无极——门店选单按批次挑）。
              -- 同 (单,商品,grade) 跨多批次时按 coalesce(nullif(lot_number,''),'') 分组 ⇒ 每行只有一个批次；
              -- 源无批次的落空串。此前（2026-12-02~12-16）是 string_agg(distinct …, '、') 拼成一串。
              coalesce(max(nullif(t.lot_number, '')), '') as lot_no,
              max(t.item_unit) as item_unit,
              -- line_key：单批时保持原值 grade（存量 99%+ 都是 '0'）；同 (单,商品,grade) 有多个批次分组时
              -- 追加批次 md5 前 12 位（稳定、ASCII，满足 SubmitBody 的 [0-9A-Za-z_-]{1,32} 与 32 位上限）。
              case when count(*) over (partition by t.org, t.order_no, t.item_code, coalesce(t.item_grade_num, 0)) > 1
                   then coalesce(t.item_grade_num, 0)::text || '-' || substr(md5(coalesce(nullif(t.lot_number, ''), '')), 1, 12)
                   else coalesce(t.item_grade_num, 0)::text
              end as line_key,
              sum(t.quantity) as quantity,
              sum(t.out_money) as money,
              round(sum(t.out_money) / nullif(sum(t.quantity), 0) * 100)::bigint as price_minor,
              null::text as client_fid
         from staging.stg_lemeng_transfer_out t
         left join staging.stg_lemeng_branch b
           on b.system_book = t.system_book and b.branch_num = t.branch_num
          and b.snapshot = (select max(snapshot) from staging.stg_lemeng_branch)
        where t.state_code = 3 and t.out_money is not null and t.out_money > 0
        group by t.org, t.order_no, t.item_code, coalesce(t.item_grade_num, 0),
                 coalesce(nullif(t.lot_number, ''), '')
       having sum(t.quantity) > 0
       union all
       select m.org,
              'wholesale' as source,
              m.store_code, m.store_name, m.order_no, m.bizday, m.create_time,
              -- 出库时间 = 源单审核时间（#3307；与 MO 分支同一位、同一输出名）
              m.audit_time as order_out_time,
              -- ⚠️ 列顺序必须与上面的 MO 分支逐位一致（union all 按位置对齐）：
              -- item_code, item_name, lot_no, item_unit, line_key, ...
              m.item_code, m.item_name, m.lot_number as lot_no, m.item_unit,
              m.order_detail_num::text as line_key,
              m.quantity, m.money, m.price_minor, m.client_fid
         from wo_mapped m`
}

/**
 * 取价面写库 SQL。**列清单 / select / unnest 别名三处必须同名同序**——这条 insert 只在发布
 * 真跑时才执行，列名与 `$n` 个数对不上没有第二道闸（#3307 起导出给单测逐处比对）。
 * @returns {string}
 */
export function buildFaceInsertSql() {
  return `insert into data.dim_settlement_order_line (org, source, store_code, store_name, order_no, order_bizday, order_time, order_out_time, item_code, item_name, lot_no, item_unit, line_key, quantity, money, price_minor)
           select t.org, t.source, t.store_code, t.store_name, t.order_no, t.order_bizday, t.order_time, t.order_out_time, t.item_code, t.item_name, t.lot_no, t.item_unit, t.line_key, t.quantity, t.money, t.price_minor
             from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::date[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::decimal(14,6)[], $15::decimal(14,2)[], $16::bigint[]) as
                  t(org, source, store_code, store_name, order_no, order_bizday, order_time, order_out_time, item_code, item_name, lot_no, item_unit, line_key, quantity, money, price_minor)`
}

/**
 * 一批取价面行 → insert 的列数组；第 N 个数组对应 `buildFaceInsertSql()` 的第 N 列。
 * @param {any[]} chunk
 * @returns {any[][]}
 */
export function faceInsertArrays(chunk) {
  const col = (/** @type {(r: any) => unknown} */ pick) => chunk.map((/** @type {any} */ r) => pick(r))
  return [
    col((r) => r.org),
    col((r) => String(r.source)),
    col((r) => String(r.store_code)),
    col((r) => (r.store_name === null ? null : String(r.store_name))),
    col((r) => String(r.order_no)),
    col((r) => String(r.order_bizday)),
    col((r) => (r.order_time === null ? null : String(r.order_time))),
    col((r) => (r.order_out_time === null || r.order_out_time === undefined ? null : String(r.order_out_time))),
    col((r) => String(r.item_code)),
    col((r) => (r.item_name === null ? null : String(r.item_name))),
    col((r) => (r.lot_no === null || r.lot_no === undefined ? '' : String(r.lot_no))),
    col((r) => (r.item_unit === null || r.item_unit === undefined ? null : String(r.item_unit))),
    col((r) => String(r.line_key)),
    col((r) => (r.quantity === null ? null : Number(r.quantity))),
    col((r) => (r.money === null ? null : Number(r.money))),
    col((r) => Number(r.price_minor)),
  ]
}

/** 哈希字段边界标记：把四个字段混进同一个 32 位哈希，避免简单拼接造成额外碰撞。 */
const FACE_KEY_FIELD_SEP = 0x001f

/**
 * 把一个字段的字符混入 32 位 FNV-1a 风格哈希（纯数值运算，不分配字符串）。
 * @param {number} h
 * @param {unknown} value
 * @returns {number}
 */
function hashFaceKeyField(h, value) {
  const s = String(value)
  for (let i = 0; i < s.length; i += 1) {
    h = Math.imul(h ^ s.charCodeAt(i), 0x01000193)
  }
  return Math.imul(h ^ FACE_KEY_FIELD_SEP, 0x01000193)
}

/**
 * 取价面主键 (org, order_no, item_code, line_key) 的 32 位哈希（`>>> 0` 无符号）。
 * 只做**第一轮无分配预筛**：相同主键必得相同哈希；哈希碰撞由慢路径按原文精确复核，
 * 因此碰撞只影响性能、不影响判重正确性。
 * @param {{ source: string, org: string, order_no: string, item_code: string, line_key: string }} r
 * @returns {number}
 */
function hashFaceKey(r) {
  let h = 0x811c9dc5
  h = hashFaceKeyField(h, r.org)
  h = hashFaceKeyField(h, r.order_no)
  h = hashFaceKeyField(h, r.item_code)
  h = hashFaceKeyField(h, r.line_key)
  return h >>> 0
}

/**
 * 找出 dim_settlement_order_line 主键 (org, order_no, item_code, line_key) 重复的行组，
 * 并按 source 组合归因（不吞重复：调用方 assertFaceKeysUnique 会拒绝写入）。
 *
 * 为什么在 insert 前显式查（#3022 复盘）：PG 的 23505 只说「某一行 already exists」，
 * 看不出重复是源侧 staging 本就有多行、还是 union 列错位把单位塞进 line_key，也看不到组数。
 * 归类：
 *   · wholesale            ⇒ 上游 stg_lemeng_wholesale_out 同单同行多行（源侧/跨分区重复落盘）；
 *   · transfer             ⇒ MO 分支聚合失效（group by 键与 line_key 不一致）；
 *   · transfer+wholesale   ⇒ MO/WO 单号空间相撞或 union 列错位（契约破坏）。
 *
 * ⚠️ 内存形状（#3273，2026-12-17 生产 exit 134 OOM）：取价面约 125 万行，正常情况全唯一。
 *    旧实现对**每一行**建 Map entry `{count, sources:Set, label}` + `JSON.stringify(parts)` key，
 *    在 2048MB 堆上限下与全量行集叠加直接 OOM。这里改成两段式：
 *    ① 快路径：只建一个 4 字节/行的 `Uint32Array` 哈希，原地排序后看相邻是否相等——
 *       全唯一时无任何字符串/Map/Set/对象分配（125 万行约 5MB），判完即返回 0 重复；
 *    ② 慢路径：只有出现哈希相同（真重复**或**碰撞）才回扫候选行，按原文排序后扫相邻精确分组
 *       （不建全量 Map，候选再多也只多一个引用数组），保留原有归因/示例语义。
 *       碰撞会不会漏报重复？不会——相同主键必同哈希，落入候选集后精确复核；
 *       会不会误报？不会——候选行按原文分组，只有 count≥2 的精确 key 才算重复。
 *
 * @param {readonly { source: string, org: string, order_no: string, item_code: string, line_key: string }[]} rows
 * @returns {{ duplicateGroupCount: number, duplicateRowCount: number, groupsBySources: Record<string, number>, samples: Array<{ key: string, count: number, sources: string[] }> }}
 */
export function findDuplicateFaceKeys(rows) {
  const n = rows.length
  const hashes = new Uint32Array(n)
  for (let i = 0; i < n; i += 1) {
    hashes[i] = hashFaceKey(rows[i])
  }
  hashes.sort()
  /** @type {Set<number> | null} */
  let candidateHashes = null
  for (let i = 1; i < n; i += 1) {
    if (hashes[i] === hashes[i - 1]) {
      if (candidateHashes === null) candidateHashes = new Set()
      candidateHashes.add(/** @type {number} */ (hashes[i]))
    }
  }
  if (candidateHashes === null) {
    return { duplicateGroupCount: 0, duplicateRowCount: 0, groupsBySources: {}, samples: [] }
  }

  // 慢路径（真重复或哈希碰撞）：只留候选行的引用，按原文排序后扫相邻分组；
  // 不按行建 Map/Set/对象，避免「数据烂到大量重复时硬闸自己 OOM、报不出归因」。
  /** @type {Array<{ source: string, org: string, order_no: string, item_code: string, line_key: string }>} */
  const candidates = []
  for (let i = 0; i < n; i += 1) {
    if (candidateHashes.has(hashFaceKey(rows[i]))) candidates.push(rows[i])
  }
  candidates.sort(compareFaceKeys)
  /** @type {Record<string, number>} */
  const groupsBySources = {}
  /** @type {Array<{ key: string, count: number, sources: string[] }>} */
  const samples = []
  let duplicateGroupCount = 0
  let duplicateRowCount = 0
  for (let i = 0; i < candidates.length;) {
    let j = i + 1
    while (j < candidates.length && compareFaceKeys(candidates[i], candidates[j]) === 0) j += 1
    const count = j - i
    if (count >= 2) {
      const r = candidates[i]
      const parts = [String(r.org), String(r.order_no), String(r.item_code), String(r.line_key)]
      /** @type {Set<string>} */
      const sources = new Set()
      for (let k = i; k < j; k += 1) sources.add(String(candidates[k].source))
      const sortedSources = [...sources].sort()
      const combo = sortedSources.join('+')
      groupsBySources[combo] = (groupsBySources[combo] ?? 0) + 1
      duplicateRowCount += count
      duplicateGroupCount += 1
      // samples 只保留排序后的前 10 组（count desc，同数按 label localeCompare），
      // 避免大量重复组时把全部标签留在堆里。
      const sample = { key: `(${parts.join(', ')})`, count, sources: sortedSources }
      if (samples.length < 10) {
        samples.push(sample)
        samples.sort(compareSamples)
      } else if (compareSamples(sample, samples[samples.length - 1]) < 0) {
        samples[samples.length - 1] = sample
        samples.sort(compareSamples)
      }
    }
    i = j
  }
  return {
    duplicateGroupCount,
    duplicateRowCount,
    groupsBySources,
    samples: samples.slice(0, 10),
  }
}

/**
 * 面主键按原文字段逐项比较（仅用于慢路径排序/相邻判等；相等返回 0）。
 * @param {{ org: string, order_no: string, item_code: string, line_key: string }} a
 * @param {{ org: string, order_no: string, item_code: string, line_key: string }} b
 * @returns {number}
 */
function compareFaceKeys(a, b) {
  const aOrg = String(a.org)
  const bOrg = String(b.org)
  if (aOrg !== bOrg) return aOrg < bOrg ? -1 : 1
  const aOrder = String(a.order_no)
  const bOrder = String(b.order_no)
  if (aOrder !== bOrder) return aOrder < bOrder ? -1 : 1
  const aItem = String(a.item_code)
  const bItem = String(b.item_code)
  if (aItem !== bItem) return aItem < bItem ? -1 : 1
  const aLine = String(a.line_key)
  const bLine = String(b.line_key)
  if (aLine !== bLine) return aLine < bLine ? -1 : 1
  return 0
}

/**
 * 错误示例排序：重复行数降序，同数按 label 升序（与原实现一致）。
 * @param {{ key: string, count: number }} a
 * @param {{ key: string, count: number }} b
 * @returns {number}
 */
function compareSamples(a, b) {
  return b.count - a.count || a.key.localeCompare(b.key)
}

/**
 * 发布前硬闸：主键重复即抛错（调用点在开启写事务之前；只报错不静默去重/不吞行）。
 * @param {readonly { source: string, org: string, order_no: string, item_code: string, line_key: string }[]} rows
 * @returns {void}
 */
export function assertFaceKeysUnique(rows) {
  const dup = findDuplicateFaceKeys(rows)
  if (dup.duplicateGroupCount === 0) return
  const breakdown = Object.entries(dup.groupsBySources)
    .map(([sources, n]) => `${sources}=${n}`)
    .join('，')
  const samples = dup.samples.map((s) => `${s.key} ×${s.count}`).join('；')
  throw new Error(
    `dim_settlement_order_line 主键 (org, order_no, item_code, line_key) 重复 ${dup.duplicateGroupCount} 组`
    + `（涉及 ${dup.duplicateRowCount} 行；按 source：${breakdown}）—— 拒绝写入。`
    + `排查：wholesale 组 ⇒ 源侧 stg_lemeng_wholesale_out 同单同行多行（查同 order_no/order_detail_num 是否跨 bizday 重复）；`
    + `transfer 组 ⇒ MO 分支聚合失效（group by 与 line_key 不一致）；`
    + `transfer+wholesale 组 ⇒ MO*/WO* 单号空间相撞或 union 列错位（line_key 取到非行号值）。`
    + `示例：${samples}`,
  )
}

async function main() {
  // 两个连接分属两库：pg 客户端从 modules/data 解析（scripts/ 不自带 pg 依赖，同 sync 脚本）
  const requireFromModule = createRequire(new URL('../../modules/data/package.json', import.meta.url))
  const { Client } = requireFromModule('pg')

  const warehouse = new Client({ connectionString: requireEnv('DATA_WAREHOUSE_URL') })
  const platform = new Client({ connectionString: requireEnv('DATABASE_URL') })
  await warehouse.connect()
  await platform.connect()

  try {
    // ── dim_branch：两账套全量门店，键 = 账套:源编码（#3321）──
    const branchMax = await warehouse.query(
      `select coalesce(max(snapshot)::text,'') as s from staging.stg_lemeng_branch`,
    )
    const branchSnapshot = branchMax.rows[0].s
    if (branchSnapshot !== '') {
      const branches = await warehouse.query(buildBranchPublishSql(), [branchSnapshot])
      await platform.query('begin')
      try {
        await platform.query('delete from data.dim_branch')
        for (const b of branches.rows) {
          await platform.query(
            `insert into data.dim_branch (org, code, branch_code, name, enable, address, phone, region_id, province, city, district, source_book, snapshot)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::date)`,
            [b.org, String(b.code), String(b.branch_code), b.name, b.enable, b.address, b.phone, b.region_id, b.province, b.city, b.district, b.system_book, branchSnapshot],
          )
        }
        await platform.query('commit')
      } catch (err) {
        await platform.query('rollback')
        throw err
      }
      console.log(`${SCRIPT_NAME}: dim_branch snapshot=${branchSnapshot} —— ${branches.rows.length} 行（两账套全量，键=账套:源编码）`)
    } else {
      console.log(`${SCRIPT_NAME}: staging 无门店维行，dim_branch 发布 0 行（上游未物化？看探活 ④）`)
    }

    // ── dim_item：同款去重（与 branch 的 snapshot 独立）；46 万行逐行 insert 太慢 ⇒
    //    unnest 批量绑定（5000 行/批）。
    const itemMax = await warehouse.query(
      `select coalesce(max(snapshot)::text,'') as s from staging.stg_lemeng_item`,
    )
    const itemSnapshot = itemMax.rows[0].s
    if (itemSnapshot !== '') {
      const items = await warehouse.query(
        `select distinct on (org, item_code)
                org, item_code, bar_code, item_name as name, spec, unit_name,
                item_sale_cease_flag as sale_cease, eliminate_flag as eliminate, system_book
           from staging.stg_lemeng_item
          where snapshot = $1::date
          order by org, item_code, eliminate asc, item_sale_cease_flag asc nulls last, system_book asc`,
        [itemSnapshot],
      )
      await platform.query('begin')
      try {
        await platform.query('delete from data.dim_item')
        /** @type {{ org: string, item_code: string, bar_code: string | null, name: string, spec: string | null, unit_name: string | null, sale_cease: boolean | null, eliminate: boolean | null, system_book: string }[]} */
        const rows = items.rows
        for (let i = 0; i < rows.length; i += 5000) {
          const chunk = rows.slice(i, i + 5000)
          await platform.query(
            `insert into data.dim_item (org, item_code, bar_code, name, spec, unit_name, sale_cease, eliminate, source_book, snapshot)
             select t.org, t.item_code, t.bar_code, t.name, t.spec, t.unit_name, t.sale_cease, t.eliminate, t.source_book, $1::date
               from unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::boolean[], $9::boolean[], $10::text[]) as
                    t(org, item_code, bar_code, name, spec, unit_name, sale_cease, eliminate, source_book)`,
            [
              itemSnapshot,
              chunk.map((r) => r.org),
              chunk.map((r) => String(r.item_code)),
              chunk.map((r) => (r.bar_code === null ? null : String(r.bar_code))),
              chunk.map((r) => r.name),
              chunk.map((r) => r.spec),
              chunk.map((r) => r.unit_name),
              chunk.map((r) => r.sale_cease),
              chunk.map((r) => r.eliminate),
              chunk.map((r) => r.system_book),
            ],
          )
        }
        await platform.query('commit')
      } catch (err) {
        await platform.query('rollback')
        throw err
      }
      console.log(`${SCRIPT_NAME}: dim_item snapshot=${itemSnapshot} —— ${items.rows.length} 行（跨账套去重后）`)
    } else {
      console.log(`${SCRIPT_NAME}: staging 无商品维行，dim_item 发布 0 行（上游未物化？看探活 ④）`)
    }

    // ── dim_item_price（#481 价格批）：门店×商品粒度的应用价 ──────────────────────
    // 换算 price_minor = round(regular_real_price * 100 / coalesce(nullif(spec_rate,0),1))
    //（口径单点在publish 侧，迁移 011 只存结果；spec_rate 真机验证 = #481 计划 Task 7 未验环节①）。
    // 过滤：regular_real_price 0/空行不发（源侧未单独设置，无诚实价；全量实测 1.07%）。
    // store_code 解析：branch_num → stg_lemeng_branch（branch_num 账套内唯一；join 取
    // 门店 staging 的最新快照——门店清单变更由它自愈）。
    // 门店键同门店维（#3321）：账套:源编码，两账套价格各自保留（同账套内按最新编辑去重）。
    const priceMax = await warehouse.query(
      `select coalesce(max(bizday)::text,'') as s from staging.stg_lemeng_item_price`,
    )
    const priceSnapshot = priceMax.rows[0].s
    if (priceSnapshot !== '') {
      // R1 增量模型：staging = 变更事件流 ⇒ 现价 = 每 key 取 last_edit_time 最新（口径单一来源；
      // 并列时取 bizday 新者）。之后再走 0/空价过滤；store_code = 账套:源编码（#3321）。
      const prices = await warehouse.query(
        `select distinct on (p.org, b.system_book, b.code, p.item_code, coalesce(p.item_grade_num, 0))
                p.org,
                b.system_book || ':' || b.code as store_code,
                p.item_code,
                coalesce(p.item_grade_num, 0) as grade_item_num,
                round(p.regular_real_price * 100 / coalesce(nullif(p.spec_rate, 0), 1))::bigint as price_minor,
                p.regular_real_price as price_raw,
                p.system_book
           from (
             select *, row_number() over (
                    partition by system_book, branch_num, item_num, item_grade_num
                    order by last_edit_time desc, bizday desc) as rn
               from staging.stg_lemeng_item_price
           ) p
           join staging.stg_lemeng_branch b
             on b.system_book = p.system_book and b.branch_num = p.branch_num
            and b.snapshot = (select max(snapshot) from staging.stg_lemeng_branch)
          where p.rn = 1
            and p.regular_real_price is not null and p.regular_real_price > 0
          order by p.org, b.system_book, b.code, p.item_code, coalesce(p.item_grade_num, 0)`,
      )
      await platform.query('begin')
      try {
        await platform.query('delete from data.dim_item_price')
        /** @type {{ org: string, store_code: string, item_code: string, grade_item_num: number, price_minor: string | number, price_raw: string | null, system_book: string }[]} */
        const priceRows = prices.rows
        for (let i = 0; i < priceRows.length; i += 5000) {
          const chunk = priceRows.slice(i, i + 5000)
          await platform.query(
            `insert into data.dim_item_price (org, store_code, item_code, grade_item_num, price_minor, price_raw, source_book, snapshot)
             select t.org, t.store_code, t.item_code, t.grade_item_num, t.price_minor, t.price_raw, t.source_book, $1::date
               from unnest($2::text[], $3::text[], $4::text[], $5::bigint[], $6::bigint[], $7::decimal[], $8::text[]) as
                    t(org, store_code, item_code, grade_item_num, price_minor, price_raw, source_book)`,
            [
              priceSnapshot,
              chunk.map((r) => r.org),
              chunk.map((r) => String(r.store_code)),
              chunk.map((r) => String(r.item_code)),
              chunk.map((r) => Number(r.grade_item_num)),
              chunk.map((r) => Number(r.price_minor)),
              chunk.map((r) => (r.price_raw === null ? null : Number(r.price_raw))),
              chunk.map((r) => r.system_book),
            ],
          )
        }
        await platform.query('commit')
      } catch (err) {
        await platform.query('rollback')
        throw err
      }
      console.log(`${SCRIPT_NAME}: dim_item_price snapshot=${priceSnapshot} —— ${prices.rows.length} 行（0/空价已滤；门店键=账套:源编码）`)
    } else {
      console.log(`${SCRIPT_NAME}: staging 无价格行，dim_item_price 发布 0 行（上游未物化？看探活 ④）`)
    }

    // ── dim_transfer_out（#499/R2 配送调出单）：工单金额依据的取价面 ────────────────
    // 粒度 = 单×商品（跨批次 sum）；仅 state_code=3（已审核；金额未定不发布）；
    // price_minor = round(sum(out_money) ÷ sum(quantity) × 100)——**按单结算口径**
    //   （实测配送单实际价 27 ≠ 档案批发价 25；口径单点在此，迁移 012 只存结果）。
    // out_money=0/空（纯赠品行）不参与。
    // 分月落地（#2468）：单条全史聚合会打爆 pg_duckdb 内存（连接 terminated）。
    // ⚠️ 不能「create temp table … as select 自 parquet」后再 insert：pg_duckdb 里 DuckDB 不支持
    //    改写 Postgres 表（实测 `DuckDB does not support modifiding Postgres tables`）。
    //    做法：按月跑 DuckDB 聚合 → 行回 JS → 用 unnest 写进 **PG temp 表**（该语句不引用 parquet，
    //    由 PG 执行）→ 最后在 temp 表上做一次 PG 聚合。语义与单条全史等价（max/sum/min 可结合）。
    /** @type {{ rows: any[] }} */
    let toRows = { rows: [] }
    if (process.env.PUBLISH_DIMS_CHUNK === '0') {
      toRows = await warehouse.query(
        `select
           t.org, t.order_no, max(t.order_type) as order_type, max(t.state_code) as state_code,
           max(t.business_date) as business_date, max(t.create_time) as create_time,
           max(t.audit_time) as audit_time, max(b.system_book || ':' || b.code) as branch_code,
           max(t.branch_name) as branch_name, max(t.out_branch_name) as out_branch_name,
           t.item_code, coalesce(t.item_grade_num, 0) as grade_item_num, max(t.item_name) as item_name,
           sum(t.quantity) as quantity, sum(t.out_money) as out_money, min(t.bizday)::text as bizday
         from staging.stg_lemeng_transfer_out t
         left join staging.stg_lemeng_branch b
           on b.system_book = t.system_book and b.branch_num = t.branch_num
          and b.snapshot = (select max(snapshot) from staging.stg_lemeng_branch)
         where t.state_code = 3 and t.out_money is not null and t.out_money > 0
         group by t.org, t.order_no, t.item_code, coalesce(t.item_grade_num, 0)
         having sum(t.quantity) > 0`,
      )
    } else {
      const months = await monthList(warehouse, 'staging.stg_lemeng_transfer_out')
      await warehouse.query('drop table if exists _pub_transfer_chunks')
      await warehouse.query(`create temp table _pub_transfer_chunks (
        org text, order_no text, order_type text, state_code int,
        business_date text, create_time text, audit_time text,
        branch_code text, branch_name text, out_branch_name text,
        item_code text, grade_item_num bigint, item_name text,
        quantity numeric(20,6), out_money numeric(20,2), bizday date)`)
      const selectSql = (/** @type {string} */ bound) => `select
           t.org, t.order_no, max(t.order_type) as order_type, max(t.state_code) as state_code,
           max(t.business_date) as business_date, max(t.create_time) as create_time,
           max(t.audit_time) as audit_time, max(b.system_book || ':' || b.code) as branch_code,
           max(t.branch_name) as branch_name, max(t.out_branch_name) as out_branch_name,
           t.item_code, coalesce(t.item_grade_num, 0) as grade_item_num, max(t.item_name) as item_name,
           sum(t.quantity) as quantity, sum(t.out_money) as out_money, cast(min(t.bizday) as varchar) as bizday
         from staging.stg_lemeng_transfer_out t
         left join staging.stg_lemeng_branch b
           on b.system_book = t.system_book and b.branch_num = t.branch_num
          and b.snapshot = (select max(snapshot) from staging.stg_lemeng_branch)
         where t.state_code = 3 and t.out_money is not null and t.out_money > 0 ${bound}
         group by t.org, t.order_no, t.item_code, coalesce(t.item_grade_num, 0)
         having sum(t.quantity) > 0`
      for (const m of months) {
        const { rows } = /** @type {{ rows: any[] }} */ (await queryWithEtagRetry(warehouse, selectSql(monthBoundSql('t', m)), `month ${m}`))
        for (let i = 0; i < rows.length; i += 5000) {
          const chunk = rows.slice(i, i + 5000)
          await warehouse.query(
            `insert into _pub_transfer_chunks
               (org, order_no, order_type, state_code, business_date, create_time, audit_time,
                branch_code, branch_name, out_branch_name, item_code, grade_item_num, item_name,
                quantity, out_money, bizday)
             select t.* from unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::text[],
                $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[],
                $12::bigint[], $13::text[], $14::numeric(20,6)[], $15::numeric(20,2)[], $16::date[])
               as t(org, order_no, order_type, state_code, business_date, create_time, audit_time,
                    branch_code, branch_name, out_branch_name, item_code, grade_item_num, item_name,
                    quantity, out_money, bizday)`,
            [
              chunk.map((r) => r.org),
              chunk.map((r) => String(r.order_no)),
              chunk.map((r) => (r.order_type === null ? null : String(r.order_type))),
              chunk.map((r) => (r.state_code === null ? null : Number(r.state_code))),
              chunk.map((r) => (r.business_date === null ? null : String(r.business_date))),
              chunk.map((r) => (r.create_time === null ? null : String(r.create_time))),
              chunk.map((r) => (r.audit_time === null ? null : String(r.audit_time))),
              chunk.map((r) => (r.branch_code === null ? null : String(r.branch_code))),
              chunk.map((r) => (r.branch_name === null ? null : String(r.branch_name))),
              chunk.map((r) => (r.out_branch_name === null ? null : String(r.out_branch_name))),
              chunk.map((r) => String(r.item_code)),
              chunk.map((r) => Number(r.grade_item_num)),
              chunk.map((r) => (r.item_name === null ? null : String(r.item_name))),
              chunk.map((r) => (r.quantity === null ? null : String(r.quantity))),
              chunk.map((r) => (r.out_money === null ? null : String(r.out_money))),
              chunk.map((r) => (r.bizday instanceof Date ? r.bizday.toISOString().slice(0, 10) : String(r.bizday))),
            ],
          )
        }
      }
      toRows = await warehouse.query(
        `select org, order_no,
                max(order_type) as order_type, max(state_code) as state_code,
                max(business_date) as business_date, max(create_time) as create_time,
                max(audit_time) as audit_time, max(branch_code) as branch_code,
                max(branch_name) as branch_name, max(out_branch_name) as out_branch_name,
                item_code, grade_item_num, max(item_name) as item_name,
                sum(quantity) as quantity, sum(out_money) as out_money,
                min(bizday)::text as bizday
           from _pub_transfer_chunks
          group by org, order_no, item_code, grade_item_num`,
      )
      await warehouse.query('drop table if exists _pub_transfer_chunks')
    }
    await platform.query('begin')
    try {
      await platform.query('delete from data.dim_transfer_out')
      /** @type {{ org: string, order_no: string, order_type: string | null, state_code: number, business_date: string | null, create_time: string | null, audit_time: string | null, branch_code: string | null, branch_name: string | null, out_branch_name: string | null, item_code: string, grade_item_num: number, item_name: string | null, quantity: string | number | null, out_money: string | number | null, bizday: string }[]} */
      const toRowsAll = toRows.rows
      for (let i = 0; i < toRowsAll.length; i += 5000) {
        const chunk = toRowsAll.slice(i, i + 5000)
        await platform.query(
          `insert into data.dim_transfer_out (org, order_no, order_type, state_code, business_date, create_time, audit_time, branch_code, branch_name, out_branch_name, item_code, item_grade_num, item_name, quantity, out_money, price_minor, bizday)
           select t.org, t.order_no, t.order_type, t.state_code, t.business_date, t.create_time, t.audit_time, t.branch_code, t.branch_name, t.out_branch_name, t.item_code, t.grade_item_num, t.item_name, t.quantity, t.out_money,
                  round(t.out_money / nullif(t.quantity, 0) * 100)::bigint as price_minor,
                  t.bizday
             from unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::bigint[], $13::text[], $14::decimal(14,6)[], $15::decimal(14,2)[], $16::date[]) as
                  t(org, order_no, order_type, state_code, business_date, create_time, audit_time, branch_code, branch_name, out_branch_name, item_code, grade_item_num, item_name, quantity, out_money, bizday)`,
          [
            chunk.map((r) => r.org),
            chunk.map((r) => String(r.order_no)),
            chunk.map((r) => (r.order_type === null ? null : String(r.order_type))),
            chunk.map((r) => (r.state_code === null ? null : Number(r.state_code))),
            chunk.map((r) => (r.business_date === null ? null : String(r.business_date))),
            chunk.map((r) => (r.create_time === null ? null : String(r.create_time))),
            chunk.map((r) => (r.audit_time === null ? null : String(r.audit_time))),
            chunk.map((r) => (r.branch_code === null ? '' : String(r.branch_code))),
            chunk.map((r) => (r.branch_name === null ? null : String(r.branch_name))),
            chunk.map((r) => (r.out_branch_name === null ? null : String(r.out_branch_name))),
            chunk.map((r) => String(r.item_code)),
            chunk.map((r) => Number(r.grade_item_num)),
            chunk.map((r) => (r.item_name === null ? null : String(r.item_name))),
            chunk.map((r) => (r.quantity === null ? null : Number(r.quantity))),
            chunk.map((r) => (r.out_money === null ? null : Number(r.out_money))),
            chunk.map((r) => String(r.bizday)),
          ],
        )
      }
      await platform.query('commit')
    } catch (err) {
      await platform.query('rollback')
      throw err
    }
    console.log(`${SCRIPT_NAME}: dim_transfer_out —— ${toRows.rows.length} 行（仅审核单；price_minor=按单结算基本单位分价）`)
    // 释放已完成阶段的行集（#3273）：约 100 万行对象若被本作用域持有到函数末尾，会与
    // 后面取价面全量行叠加占堆。显式清空让 GC 尽早回收（wholesale 段同理）。
    toRows = { rows: [] }

    // ── dim_wholesale_out（#499/R3 批发销售单）：外部批发客户的取价面 ────────────────
    // 行粒度直通（order_detail_num 同单内唯一，无需聚合）；仅 state_code=3；
    // price_minor = round(money ÷ nullif(quantity,0) × 100)——基本单位分价（口径单点在此）。
    // money ≤ 0/空（纯赠品行）不发。
    // 分月落地（#2468）：行粒度直通，按 bizday 月块写入 temp 表，最后统一取。
    /** @type {{ rows: any[] }} */
    let woRows = { rows: [] }
    if (process.env.PUBLISH_DIMS_CHUNK === '0') {
      woRows = await warehouse.query(
        `select t.org, t.order_no, t.client_fid, t.state_code, t.branch_num, t.item_code,
                t.order_detail_num, t.item_name, t.quantity, t.money,
                round(t.money / nullif(t.quantity, 0) * 100)::bigint as price_minor,
                t.bizday::text as bizday
           from staging.stg_lemeng_wholesale_out t
          where t.state_code = 3 and t.money is not null and t.money > 0
            and t.quantity is not null and t.quantity > 0`,
      )
    } else {
      const months = await monthList(warehouse, 'staging.stg_lemeng_wholesale_out')
      await warehouse.query('drop table if exists _pub_wholesale_chunks')
      await warehouse.query(`create temp table _pub_wholesale_chunks (
        org text, order_no text, client_fid text, state_code int, branch_num int,
        item_code text, item_name text, order_detail_num bigint,
        quantity numeric(14,6), money numeric(14,2), bizday date)`)
      const selectSql = (/** @type {string} */ bound) => `select t.org, t.order_no, t.client_fid, t.state_code,
                t.branch_num, t.item_code, t.order_detail_num, t.item_name,
                t.quantity, t.money, cast(t.bizday as varchar) as bizday
           from staging.stg_lemeng_wholesale_out t
          where t.state_code = 3 and t.money is not null and t.money > 0
            and t.quantity is not null and t.quantity > 0 ${bound}`
      for (const m of months) {
        const { rows } = /** @type {{ rows: any[] }} */ (await queryWithEtagRetry(warehouse, selectSql(monthBoundSql('t', m)), `month ${m}`))
        for (let i = 0; i < rows.length; i += 5000) {
          const chunk = rows.slice(i, i + 5000)
          await warehouse.query(
            `insert into _pub_wholesale_chunks
               (org, order_no, client_fid, state_code, branch_num, item_code, item_name,
                order_detail_num, quantity, money, bizday)
             select t.* from unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::int[],
                $6::text[], $7::text[], $8::bigint[], $9::numeric(14,6)[], $10::numeric(14,2)[], $11::date[])
               as t(org, order_no, client_fid, state_code, branch_num, item_code, item_name,
                    order_detail_num, quantity, money, bizday)`,
            [
              chunk.map((r) => r.org),
              chunk.map((r) => String(r.order_no)),
              chunk.map((r) => (r.client_fid === null ? null : String(r.client_fid))),
              chunk.map((r) => (r.state_code === null ? null : Number(r.state_code))),
              chunk.map((r) => (r.branch_num === null ? null : Number(r.branch_num))),
              chunk.map((r) => String(r.item_code)),
              chunk.map((r) => (r.item_name === null ? null : String(r.item_name))),
              chunk.map((r) => Number(r.order_detail_num)),
              chunk.map((r) => (r.quantity === null ? null : String(r.quantity))),
              chunk.map((r) => (r.money === null ? null : String(r.money))),
              chunk.map((r) => (r.bizday instanceof Date ? r.bizday.toISOString().slice(0, 10) : String(r.bizday))),
            ],
          )
        }
      }
      woRows = await warehouse.query(
        `select org, order_no, client_fid, state_code, branch_num, item_code, item_name,
                order_detail_num, quantity, money,
                round(money / nullif(quantity, 0) * 100)::bigint as price_minor,
                bizday::text as bizday
           from _pub_wholesale_chunks`,
      )
      await warehouse.query('drop table if exists _pub_wholesale_chunks')
    }
    await platform.query('begin')
    try {
      await platform.query('delete from data.dim_wholesale_out')
      /** @type {{ org: string, order_no: string, client_fid: string | null, state_code: number | null, branch_num: number | null, item_code: string, order_detail_num: number, item_name: string | null, quantity: string | number | null, money: string | number | null, price_minor: string | number, bizday: string }[]} */
      const woRowsAll = woRows.rows
      for (let i = 0; i < woRowsAll.length; i += 5000) {
        const chunk = woRowsAll.slice(i, i + 5000)
        await platform.query(
          `insert into data.dim_wholesale_out (org, order_no, client_fid, state_code, branch_num, item_code, item_name, order_detail_num, quantity, money, price_minor, bizday)
           select t.org, t.order_no, t.client_fid, t.state_code, t.branch_num, t.item_code, t.item_name, t.order_detail_num, t.quantity, t.money, t.price_minor, t.bizday
             from unnest($1::text[], $2::text[], $3::text[], $4::int[], $5::int[], $6::text[], $7::text[], $8::int[], $9::decimal(14,6)[], $10::decimal(14,2)[], $11::bigint[], $12::date[]) as
                  t(org, order_no, client_fid, state_code, branch_num, item_code, item_name, order_detail_num, quantity, money, price_minor, bizday)`,
          [
            chunk.map((r) => r.org),
            chunk.map((r) => String(r.order_no)),
            chunk.map((r) => (r.client_fid === null ? null : String(r.client_fid))),
            chunk.map((r) => (r.state_code === null ? null : Number(r.state_code))),
            chunk.map((r) => (r.branch_num === null ? null : Number(r.branch_num))),
            chunk.map((r) => String(r.item_code)),
            chunk.map((r) => (r.item_name === null ? null : String(r.item_name))),
            chunk.map((r) => Number(r.order_detail_num)),
            chunk.map((r) => (r.quantity === null ? null : Number(r.quantity))),
            chunk.map((r) => (r.money === null ? null : Number(r.money))),
            chunk.map((r) => Number(r.price_minor)),
            chunk.map((r) => String(r.bizday)),
          ],
        )
      }
      await platform.query('commit')
    } catch (err) {
      await platform.query('rollback')
      throw err
    }
    console.log(`${SCRIPT_NAME}: dim_wholesale_out —— ${woRows.rows.length} 行（仅审核单；price_minor=基本单位分价）`)
    woRows = { rows: [] }

    // ── dim_settlement_order_line（#517 段②）：工单挂原单取价面 ────────────────────
    // 行粒度 = 原单行（MO=grade 行、WO=明细行）；只收已审且金额为正（口径同 012/013）。
    // MO 分支逐字镜像 dim_transfer_out 的查询（对平验收要求两处行集一致，别各写各的）。
    // WO 的 store_code 解析序（spec §5）：override（平台库人工对照）→ 客户档案名 ↔ dim_branch
    //   名精确同名（多命中 order by system_book，同 009 口径①）。
    // ⚠️ override 表在平台库、staging 在 warehouse 库——跨库 join 不存在 ⇒ override 对从平台库
    //    读出后**内联成字面量 VALUES** 注入 warehouse 查询（空数组走恒假 join）。
    //    不能用绑定参数：pg_duckdb 拒绝（2026-12-18 run 92274，见 buildFaceSql 头注）。
    // ⚠️ **未映射的 WO 行不进面**，distinct client_fid 清单大声红（console.error）但**不 exit
    //    非零**——发布不阻断，消费端建单 PRICE_NOT_FOUND fail-closed 兜底（spec §5）。
    // ⚠️ 数据主路/守卫旁支的教训同 gen-client（#516）：本查询一次取全（含未映射行），拆分在
    //    JS 侧做——别用 SQL 过滤后再查一遍未映射清单（两次查询间无一致性保证）。
    const overrideRows = await platform.query(
      'select client_fid, store_code from data.client_store_override',
    )
    const overrides = overrideRows.rows.map((/** @type {{ client_fid: string, store_code: string }} */ r) => ({
      clientFid: String(r.client_fid),
      storeCode: String(r.store_code),
    }))
    // SQL 构造与 union 列对齐说明见 buildFaceSql（#3022 事故：按列位置对齐，错位会撞主键）。
    let faceRows = await warehouse.query(buildFaceSql({ overrides }))
    /** @type {{ org: string, source: string, store_code: string | null, store_name: string | null, order_no: string, order_bizday: string, order_time: string | null, order_out_time: string | null, item_code: string, item_name: string | null, lot_no: string | null, item_unit: string | null, line_key: string, quantity: string | number | null, money: string | number | null, price_minor: string | number, client_fid: string | null }[]} */
    let faceRowsAll = faceRows.rows
    // 单趟分类（#3273）：旧的 3 次 filter + map 会为 125 万行造多个中间数组；顺带统计 MO/WO
    // 行数，后面写库后不必再各 filter 一遍。
    /** @type {Set<string>} */
    const unmappedFidSet = new Set()
    let unmappedRowCount = 0
    /** @type {typeof faceRowsAll} */
    const faceInsertable = []
    let faceMo = 0
    let faceWo = 0
    for (const r of faceRowsAll) {
      if (r.store_code === null) {
        if (r.source === 'wholesale') {
          unmappedRowCount += 1
          if (r.client_fid !== null) unmappedFidSet.add(String(r.client_fid))
        }
        continue
      }
      faceInsertable.push(r)
      if (r.source === 'transfer') faceMo += 1
      else if (r.source === 'wholesale') faceWo += 1
    }
    const unmappedFids = [...unmappedFidSet]
    if (unmappedFids.length > 0) {
      console.error(`${SCRIPT_NAME}: 🔴 未映射批发客户 ${unmappedFids.length} 个（涉及 ${unmappedRowCount} 行不进取价面）：${unmappedFids.join(', ')} —— 处置：data.client_store_override 补一行（client_fid→store_code），或核客户档案名与门店维名是否漂移（spec §5；消费端 PRICE_NOT_FOUND 兜底，发布不阻断）`)
    }
    // 行对象已由 faceInsertable 持有；清掉原始结果数组（只少持一个 125 万元素引用数组），
    // 避免与查重阶段叠加。
    faceRows = { rows: [] }
    faceRowsAll = []
    // 主键重复归因硬闸：在开启写事务前拦下（不吞重复、不静默去重），直接报 source 归因（#3255）。
    assertFaceKeysUnique(faceInsertable)
    await platform.query('begin')
    try {
      await platform.query('delete from data.dim_settlement_order_line')
      for (let i = 0; i < faceInsertable.length; i += 5000) {
        await platform.query(buildFaceInsertSql(), faceInsertArrays(faceInsertable.slice(i, i + 5000)))
      }
      await platform.query('commit')
    } catch (err) {
      await platform.query('rollback')
      throw err
    }
    console.log(`${SCRIPT_NAME}: dim_settlement_order_line —— ${faceInsertable.length} 行（MO ${faceMo} + WO ${faceWo}；未映射 ${unmappedFids.length} 客户不进面）`)


    // 回读验收面（不拿「没抛错」当成功）
    const check = await platform.query(
      `select (select count(*)::int from data.dim_branch) as branch,
              (select count(*)::int from data.dim_item) as item,
              (select count(*)::int from data.dim_item_price) as item_price,
              (select count(*)::int from data.dim_transfer_out) as transfer_out,
              (select count(*)::int from data.dim_wholesale_out) as wholesale_out,
              (select count(*)::int from data.dim_settlement_order_line) as settlement_line`,
    )
    console.log(
      `${SCRIPT_NAME}: 发布完成 —— 回读 dim_branch ${check.rows[0].branch} / dim_item ${check.rows[0].item} / dim_item_price ${check.rows[0].item_price} / dim_transfer_out ${check.rows[0].transfer_out} / dim_wholesale_out ${check.rows[0].wholesale_out} / dim_settlement_order_line ${check.rows[0].settlement_line}`,
    )
  } finally {
    await warehouse.end()
    await platform.end()
  }
}

// 仅作为脚本执行时跑 main；被测试 import（publish-dims.test.ts）时不触发连接/退出。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((/** @type {unknown} */ e) => {
    console.error(`${SCRIPT_NAME}: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  })
}
