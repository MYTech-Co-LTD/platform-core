// scripts/lib/data-contract.mjs — 数据契约的**共享取列/定位库**。
//
// 为什么抽出来：`scripts/check-data-contract.mjs`（B10 门禁）与 `scripts/gen-data-projection.mjs`
// （契约生成器）要做同一批事——掩 SQL 注释、取投影别名、解析契约、找生产者管线、找投影节点。
// 两处各写一份 = 判据迟早分叉（生成器认为的「投影节点」与门禁认为的不是同一个 ⇒ 生成器写绿、门禁报红）。
// 故此处是**唯一实现**，两方都 import。
//
// 设计稿：docs/superpowers/specs/2026-10-06-contract-projection-generator-design.md。
// 本文件是**纯函数 + 只读文件**——无写盘、无网络、无其它副作用。
//
// 用法：`import { readContractDoc, findProjectionNode, … } from './lib/data-contract.mjs'`。

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** 契约目录（相对仓根）。 */
export const CONTRACT_DIR = 'contracts'
/** 管线目录（相对仓根）——生产者的推导面。 */
export const PIPELINE_DIRS = ['deploy/duckle/console/pipelines', 'duckle']
/** 契约里不是「真契约」的文件名（元 schema 与模板）。 */
export const NON_CONTRACT = new Set(['_schema.schema.json', '_template.contract.json'])

/** 表单字段契约目录（件① #2706；生成物 = scripts/gen-forms-data-projection.mjs）。 */
export const FORM_DATA_PLANE_DIR = 'contracts/forms/data-plane'

/**
 * 这批 JSON **不是**湖列契约：它没有 schemaVersion / layout.prefix / 生产者管线（摊平模型读的是
 * `forms.submission` 这个**已声明**源，只是按 form_def_id 过滤 + payload 提取），按湖契约的判据
 * 必假红（schemaVersion 缺失 / 0 生产者）。它是**生成器的声明源**，纪律由自己的 `--check`
 * （gen-forms-data-projection.mjs）守。凡按「湖列契约」语义扫描 `contracts/` 的门禁/生成器
 * 都必须用本判定排除（三处：check-data-contract / gen-data-projection / check-column-scope-monotonicity；
 * check-semantics 与 check-data-models 对无 domain/table 的 json 天然跳过，不依赖本判定）。
 * @param {string} rel 仓根相对路径
 * @returns {boolean}
 */
export function isNonLakeContract(rel) {
  return rel.startsWith(`${FORM_DATA_PLANE_DIR}/`)
}
/** dbt 在 staging 层注入的列（不属契约；见 dbt/macros/subject_org.sql）。 */
export const INJECTED_STAGING_COLUMNS = ['org']

/**
 * 掩掉 SQL 注释（`--` 行注释与块注释）。**不掩字符串**——取列正则只认小写标识符，
 * 字符串里的内容不会误命中。与 check-tenant-isolation / check-data-models 同一手法。
 *
 * @param {string} src
 * @returns {string}
 */
export function maskSqlComments(src) {
  let out = ''
  let state = 'code'
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    const n = src[i + 1]
    if (state === 'code') {
      if (c === '-' && n === '-') {
        state = 'line'
        out += '  '
        i++
      } else if (c === '/' && n === '*') {
        state = 'block'
        out += '  '
        i++
      } else out += c
      continue
    }
    if (state === 'line') {
      if (c === '\n') {
        state = 'code'
        out += c
      } else out += ' '
      continue
    }
    // block
    if (c === '*' && n === '/') {
      state = 'code'
      out += '  '
      i++
    } else out += c === '\n' ? '\n' : ' '
  }
  return out
}

/**
 * 从管线 `code.sql` 的 SQL 里取输出别名序列。
 *
 * 只认**小写**标识符（排除 `CAST(x AS JSON)` 这类大写类型名），且别名后**不许紧跟 `(`**
 * （排除 `CROSS JOIN UNNEST(...) AS u(d)` 那种表别名）。
 *
 * @param {string} sql
 * @returns {string[]}
 */
export function extractPipelineAliases(sql) {
  /** @type {string[]} */
  const out = []
  const re = /\bAS\s+([a-z][a-z0-9_]*)\b(?!\s*\()/g
  let m
  while ((m = re.exec(maskSqlComments(sql))) !== null) out.push(m[1])
  return out
}

/**
 * 同一模型里的**所有** `SELECT … 顶层 FROM` 位点（按出现顺序）。
 * 为什么需要多处、以及安全阀（嵌套 select 抛错），见 `gen-data-projection.mjs` 的同名说明。
 *
 * @param {string} sql
 * @returns {{ selectStart: number, fromStart: number }[]}
 */
export function selectListBoundsAll(sql) {
  const masked = maskSqlComments(sql)
  /** @type {{ selectStart: number, fromStart: number }[]} */
  const out = []
  let cursor = 0
  for (;;) {
    const rest = masked.slice(cursor)
    // 第 1 个位点沿用 selectListBounds 的老判据（`\bselect\b`，因为 staging 前面有 config/注释块）；
    // **后续位点要求行首 select**——否则 `where … not exists (select 1 from …)` 这类**内联子查询**
    // 会被误认成新位点、把 `1` 当列区重写掉（静默写坏）。
    const sel = out.length === 0 ? /\bselect\b/i.exec(rest) : /\n[ \t]*select\b/i.exec(rest)
    if (!sel) break
    const offsetInMatch = out.length === 0 ? 0 : sel[0].toLowerCase().indexOf('select')
    const selectStart = cursor + sel.index + offsetInMatch
    const afterSel = masked.slice(selectStart)
    const from = /\n\s*from\b/i.exec(afterSel)
    if (!from) break
    const fromStart = selectStart + from.index
    if (/\bselect\b/i.test(masked.slice(selectStart + 6, fromStart))) {
      throw new Error(`投影位点（第 ${out.length + 1} 处）的选列区里出现嵌套 select —— 本生成器不支持该形态，别猜`)
    }
    out.push({ selectStart, fromStart })
    cursor = fromStart
  }
  return out
}

/**
 * 从 staging 模型的 SQL 里取投影别名序列（先掩注释；`as` 一律小写是本仓写法）。
 * 多位点时返回**第 1 处**的序列，并要求其余位点与它逐字一致（不一致即抛错）。
 *
 * @param {string} sql
 * @returns {string[]}
 */
export function extractStagingAliases(sql) {
  const masked = maskSqlComments(sql)
  const bounds = selectListBoundsAll(sql)
  /** 取一段文本里的 `as <别名>` 序列 */
  const aliasesOf = (/** @type {string} */ seg) => {
    /** @type {string[]} */
    const out = []
    const re = /\bas\s+([a-z][a-z0-9_]*)\b/g
    let m
    while ((m = re.exec(seg)) !== null) out.push(m[1])
    return out
  }
  // 单投影位点（绝大多数模型）：行为与旧版逐字等价
  if (bounds.length <= 1) return aliasesOf(masked)
  // 多位点（2026-10-20 起零售明细的冷/热两种布局，见 architecture.md §5.3）：
  // **每一处都必须是同一份列区**——不一致就抛错，别让「第二处漂了」静默通过。
  const all = bounds.map((b) => aliasesOf(masked.slice(b.selectStart, b.fromStart)))
  const first = all[0] ?? []
  for (let i = 1; i < all.length; i += 1) {
    if ((all[i] ?? []).join('\u0000') !== first.join('\u0000')) {
      throw new Error(`staging 模型的第 ${i + 1} 处投影位点与第 1 处不一致（${(all[i] ?? []).length} vs ${first.length} 列）——每一处都必须是同一份列区`)
    }
  }
  return first
}

/**
 * 递归收集目录下的 `.json` 文件（相对仓根的 posix 路径）。
 *
 * @param {string} root
 * @param {string} relDir
 * @returns {string[]}
 */
export function collectJson(root, relDir) {
  const abs = join(root, relDir)
  if (!existsSync(abs)) return []
  /** @type {string[]} */
  const out = []
  for (const ent of readdirSync(abs, { withFileTypes: true })) {
    const rel = `${relDir}/${ent.name}`
    if (ent.isDirectory()) out.push(...collectJson(root, rel))
    else if (ent.name.endsWith('.json')) out.push(rel)
  }
  return out
}

/**
 * 找 staging 模型的**仓内相对路径**。
 *
 * 为什么要「找」而不是拼死路径：模型树自 2026-10-17 起按**域**分顶层目录
 * （`dbt/models/<域>/{staging,marts}/`，客户分叉嵌在域里），见 `docs/architecture.md` §2.5
 * 与 `dbt/models/README.md`。拼 `models/common/staging/…` 会在分域后**静默找不到**——
 * 于是断言变成「没接 staging」的误报，而不是「路径该更新了」。
 *
 * 判据：在 `dbt/models/` 下的任意 `staging/` 目录里找**同名**文件，命中**恰好一个**才算找到。
 * 0 个 = 真没接；>1 个 = 同名两处（那属 `check-data-models` 规则 ④ 的红，这里只如实报出 hits）。
 *
 * @param {string} root @param {string} domain @param {string} table
 * @returns {{ rel: string | null, hits: string[] }}
 */
export function findStagingModelRel(root, domain, table) {
  const base = `stg_${domain}_${table}.sql`
  /** @type {string[]} */
  const hits = []
  /** @param {string} relDir */
  const walk = (relDir) => {
    let entries
    try {
      entries = readdirSync(join(root, relDir), { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === 'target' || ent.name === 'logs') continue
      const rel = `${relDir}/${ent.name}`
      if (ent.isDirectory()) walk(rel)
      else if (ent.name === base && rel.includes('/staging/')) hits.push(rel)
    }
  }
  walk('dbt/models')
  hits.sort()
  return { rel: hits.length === 1 ? hits[0] : null, hits }
}

/**
 * 读一份契约的关键字段。**单形状**（字段恒在）——缺字段时由调用方报违规。
 * `columns[].expr` 缺失时回落空串（生成器据此判「未回填」）。
 * `precision` / `scale` 只在 `decimal` 列上有值 —— 生成器用它产出 `numeric(p,s)` 的**精确**
 * cast 目标（裸 `numeric` 在 DuckDB 会塌成 DECIMAL(18,3)，见 gen-data-projection 的 sqlType）。
 *
 * @param {string} root
 * @param {string} rel
 * @returns {{ rel: string, raw: unknown, domain: string, table: string, prefix: string, partitionBy: string[], markerColumn: string, subject: string[], schemaVersion: unknown, consumerVersion: unknown, columns: { name: string, type: string, nullable: boolean, expr: string, precision?: number, scale?: number, sensitivity?: string }[] } | null}
 */
export function readContractDoc(root, rel) {
  /** @type {any} */
  let doc
  try {
    doc = JSON.parse(readFileSync(join(root, rel), 'utf8'))
  } catch {
    return null
  }
  const layout = doc && typeof doc.layout === 'object' && doc.layout !== null ? doc.layout : {}
  const cols = Array.isArray(doc?.columns) ? doc.columns : []
  const batch = doc && typeof doc.batch === 'object' && doc.batch !== null ? doc.batch : {}
  return {
    rel,
    // 原始文档（元 schema 校验要用**未经归一**的形状：归一后的对象看起来永远合法）
    raw: doc,
    domain: String(doc?.domain ?? ''),
    table: String(doc?.table ?? ''),
    prefix: String(layout.prefix ?? ''),
    // 分区键与批次标记列：跨字段约束（contracts/README §4.2 ①②④⑥）要它们，
    // 但**加字段必须保持「不 coerce 成看似合法」**——缺省就是空数组 / ''，门禁自己判。
    partitionBy: Array.isArray(layout.partitionBy) ? layout.partitionBy.map(String) : [],
    markerColumn: typeof batch.markerColumn === 'string' ? batch.markerColumn : '',
    // 主体键（覆盖度判据的分组键，§4.2 ⑤）：单列或数组，缺省 = 空数组（不参与判据，门禁自己判）。
    subject: Array.isArray(doc?.subject)
      ? doc.subject.map(String)
      : (typeof doc?.subject === 'string' && doc.subject !== '' ? [doc.subject] : []),
    schemaVersion: doc?.schemaVersion,
    consumerVersion: doc?.consumerVersion,
    columns: cols.map((/** @type {any} */ c) => ({
      name: String(c?.name ?? ''),
      type: String(c?.type ?? ''),
      nullable: Boolean(c?.nullable),
      expr: String(c?.expr ?? ''),
      precision: typeof c?.precision === 'number' ? c.precision : undefined,
      scale: typeof c?.scale === 'number' ? c.scale : undefined,
      // `sensitivity` **原样**透传（不 coerce）：缺省必须保持 `undefined`（= 未声明），
      // 非字符串的坏值也要原样留给门禁去报——在这里静默归一成 undefined 就等于
      // 「打错的标记被当成不敏感放行」，正是 sensitivity 闭集要防的那一类。
      sensitivity: c?.sensitivity,
    })),
  }
}

/**
 * 生产者 = 有 `snk.*` 节点的属性里写着该 prefix 的管线（**排除只读的 `src.*` 引用**，
 * 该收窄见 #447，与 B10 规则② 同源）。
 *
 * @param {string} root
 * @param {string} prefix
 * @returns {string[]}
 */
export function findProducerPipelines(root, prefix) {
  return PIPELINE_DIRS.flatMap((d) => collectJson(root, d)).filter((p) => {
    // 窗口变体（文件名含 `.backfill.` / `.catchup.`）**不是生产者**：它的窗口 token（`${BIZDAY}` /
    // `${date-3d}`）就在选列区里，与契约 expr（`${date-2d}` 族）恒不一致 ⇒ 生成器按契约归一会把
    // 参数化/错日窗口打回常量窗（2026-10-12 实测：wholesale backfill 的 bizday 行被重写、gen --check 红；
    // 2026-10-27 #1079 同型：catchup 的 `${date-3d}` 被改写成 `${date-2d}`）。
    // 变体由 API params / 独立排班驱动，不属「列集唯一事实源」的归一面；列集正确性由
    // gen-inventory-snapshot-variants.js 的「由主管线派生 + --check」保证（变体与主管线恒同源）。
    if (p.includes('.backfill.') || p.includes('.catchup.')) return false
    // 前缀匹配带 `/` 边界（2026-10-13 W2 实测）：`lemeng/client` 不得命中 `lemeng/client_expense`
    // 的 sink key——子串匹配把费用管线误当 client 契约的生产者，gen 按错契约重写其投影。
    const bounded = prefix.endsWith('/') ? prefix : prefix + '/'
    try {
      /** @type {any} */
      const doc = JSON.parse(readFileSync(join(root, p), 'utf8'))
      const nodes = Array.isArray(doc?.nodes) ? doc.nodes : []
      return nodes.some(
        (/** @type {any} */ n) =>
          typeof n?.data?.componentId === 'string' &&
          n.data.componentId.startsWith('snk.') &&
          JSON.stringify(n?.data?.properties ?? {}).includes(bounded),
      )
    } catch {
      return false
    }
  })
}

/**
 * 投影节点 = 该管线里**唯一**一个 `code.sql`，其输出别名序列 == 契约列序（逐列同序）。
 * 返回 null 表示 0 个或 ≥2 个（调用方报错，不猜）。
 *
 * @param {unknown} doc
 * @param {string[]} columnNames
 * @returns {{ id: string, sql: string, aliases: string[] } | null}
 */
export function findProjectionNode(doc, columnNames) {
  /** @type {any} */
  const d = doc
  const nodes = Array.isArray(d?.nodes) ? d.nodes : []
  /** @type {{ id: string, sql: string, aliases: string[] }[]} */
  const hits = []
  for (const n of nodes) {
    if (n?.data?.componentId !== 'code.sql') continue
    const sql = n?.data?.properties?.sql
    if (typeof sql !== 'string') continue
    const aliases = extractPipelineAliases(sql)
    if (aliases.length > 0 && aliases.join('\u0000') === columnNames.join('\u0000')) {
      hits.push({ id: String(n?.id ?? ''), sql, aliases })
    }
  }
  return hits.length === 1 ? hits[0] : null
}
