// scripts/lemeng/publish-dims.test.ts — 取价面发布回归守卫（#3022 / #3023 主键冲突事故，#3255）。
//
// 不连库：守「2026-12-02 生产事故」这一类结构性回归——
//   ① MO `union all` WO 按**列位置**对齐：两分支的列序必须逐位一致，否则 WO 的
//      `line_key` 会取到单位（如「个」）⇒ 同单同商品多行撞主键
//      `dim_settlement_order_line_pkey (org, order_no, item_code, line_key)`；
//   ② 发布前必须显式检查主键重复并按 source 归因（wholesale=源侧 staging 重复、
//      transfer=MO 聚合失效、transfer+wholesale=单号空间相撞/列错位），**不静默去重**；
//   ③ （#3307）写库 insert 的列清单 / select / unnest 别名 / 列数组四处同名同序——
//      这条 SQL 只在发布真跑时才执行，错位没有第二道闸。
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import {
  assertFaceKeysUnique, buildBranchPublishSql, buildFaceInsertSql, buildFaceSql, faceInsertArrays, findDuplicateFaceKeys,
} from './publish-dims.mjs'

/** @typedef {{ expr: string, name: string }} SelectEntry */
type SelectEntry = { expr: string; name: string }

/** 去掉 `--` 行注释（SQL 里没有块注释；不影响单引号里的内容，注释都在行尾/独立行）。 */
function stripLineComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, '')
}

/** 跳过单引号字符串与括号，找从 start 起深度 0 处的 SQL 关键字（整词匹配）。 */
function findTopLevelKeyword(s: string, keyword: string, start = 0): number {
  const kw = keyword.toLowerCase()
  let depth = 0
  let inStr = false
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i] ?? ''
    if (inStr) {
      if (ch === "'") {
        if (s[i + 1] === "'") i += 1
        else inStr = false
      }
      continue
    }
    if (ch === "'") {
      inStr = true
      continue
    }
    if (ch === '(') {
      depth += 1
      continue
    }
    if (ch === ')') {
      depth -= 1
      continue
    }
    if (depth !== 0 || ch.toLowerCase() !== kw[0]) continue
    const prev = i === 0 ? ' ' : (s[i - 1] ?? ' ')
    const slice = s.slice(i, i + kw.length).toLowerCase()
    const next = s[i + kw.length] ?? ' '
    if (!/[a-z0-9_]/i.test(prev) && slice === kw && !/[a-z0-9_]/i.test(next)) return i
  }
  return -1
}

/** 按顶层逗号切 select 列表（尊重括号与单引号字符串）。 */
function splitTopLevelCommas(list: string): string[] {
  const out: string[] = []
  let depth = 0
  let inStr = false
  let start = 0
  for (let i = 0; i < list.length; i += 1) {
    const ch = list[i] ?? ''
    if (inStr) {
      if (ch === "'") {
        if (list[i + 1] === "'") i += 1
        else inStr = false
      }
      continue
    }
    if (ch === "'") {
      inStr = true
      continue
    }
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === ',' && depth === 0) {
      out.push(list.slice(start, i))
      start = i + 1
    }
  }
  out.push(list.slice(start))
  return out.map((x) => x.trim()).filter(Boolean)
}

/** 推断 select 表达式的输出列名：末尾 `as name`，否则表达式最后一个标识符（如 `t.org` ⇒ org）。 */
function outputName(expr: string): string {
  const asMatch = expr.match(/\bas\s+([a-z_][a-z0-9_]*)\s*$/i)
  if (asMatch?.[1]) return asMatch[1].toLowerCase()
  const ident = expr.match(/([a-z_][a-z0-9_]*)\s*$/i)
  if (!ident?.[1]) throw new Error(`无法解析列别名: ${expr}`)
  return ident[1].toLowerCase()
}

/** 抓取 `select … from` 的顶层 select 列表。 */
function selectEntries(sql: string, selectKeywordIdx: number): SelectEntry[] {
  const listStart = selectKeywordIdx + 'select'.length
  const fromIdx = findTopLevelKeyword(sql, 'from', listStart)
  if (fromIdx < 0) throw new Error('找不到顶层 from')
  return splitTopLevelCommas(sql.slice(listStart, fromIdx)).map((expr) => ({ expr, name: outputName(expr) }))
}

/** 拆出 MO 分支与 WO 分支各自的 select 列表（顶层 union all）。 */
function unionBranchColumns(sql: string): { mo: SelectEntry[], wo: SelectEntry[] } {
  const cleaned = stripLineComments(sql)
  const unionIdx = findTopLevelKeyword(cleaned, 'union all')
  if (unionIdx < 0) throw new Error('找不到顶层 union all')
  const moSelect = findTopLevelKeyword(cleaned, 'select', 0)
  const woSelect = findTopLevelKeyword(cleaned, 'select', unionIdx + 'union all'.length)
  if (moSelect < 0 || woSelect < 0) throw new Error('找不到分支 select')
  return { mo: selectEntries(cleaned, moSelect), wo: selectEntries(cleaned, woSelect) }
}

/** 期望列序（MO 分支输出名 / WO 分支输出名）。
 *  2026-12-18（#3307）：`order_time` 之后多一列出库时间 `order_out_time`（= 源单审核时间）。 */
const EXPECTED_MO = [
  'org', 'source', 'store_code', 'store_name', 'order_no', 'order_bizday', 'order_time', 'order_out_time',
  'item_code', 'item_name', 'lot_no', 'item_unit', 'line_key', 'quantity', 'money',
  'price_minor', 'client_fid',
]
const EXPECTED_WO = [
  'org', 'source', 'store_code', 'store_name', 'order_no', 'bizday', 'create_time', 'order_out_time',
  'item_code', 'item_name', 'lot_no', 'item_unit', 'line_key', 'quantity', 'money',
  'price_minor', 'client_fid',
]

/** 列对齐判据：空数组 = 对齐；否则返回逐条可读的告警。 */
function unionAlignmentIssues(sql: string): string[] {
  const { mo, wo } = unionBranchColumns(sql)
  const issues: string[] = []
  const moNames = mo.map((c) => c.name)
  const woNames = wo.map((c) => c.name)
  if (moNames.join(',') !== EXPECTED_MO.join(',')) {
    issues.push(`MO 分支列序不符：期望 ${EXPECTED_MO.join(',')}，实际 ${moNames.join(',')}`)
  }
  if (woNames.join(',') !== EXPECTED_WO.join(',')) {
    issues.push(`WO 分支列序不符：期望 ${EXPECTED_WO.join(',')}，实际 ${woNames.join(',')}`)
  }
  return issues
}

describe('publish-dims dim_settlement_order_line union 列对齐（#3022 回归）', () => {
  it('★ MO / WO 两分支列序逐位一致，且 WO line_key 取 order_detail_num（不是单位）', () => {
    const sql = buildFaceSql({ overrides: [] })
    expect(unionAlignmentIssues(sql)).toEqual([])
    const { mo, wo } = unionBranchColumns(sql)
    // 事故根因位：lot_no / item_unit / line_key 三列的源列映射。
    expect(wo[10]?.expr).toMatch(/m\.lot_number\s+as\s+lot_no/i)
    expect(wo[11]?.expr).toMatch(/m\.item_unit/i)
    expect(wo[12]?.expr).toMatch(/m\.order_detail_num::text\s+as\s+line_key/i)
    expect(mo[12]?.expr).toMatch(/item_grade_num/i)
    expect(mo[12]?.expr).toMatch(/as\s+line_key/i)
    // 2026-12-17：MO 按批次拆行（一行=一个批次）——lot_no 是单值（不再是「、」聚合），
    // 多批时 line_key 追加批次哈希；单批保持原 grade。
    expect(mo[10]?.expr).not.toMatch(/string_agg/i)
    expect(mo[10]?.expr).toMatch(/lot_number/i)
    expect(mo[12]?.expr).toMatch(/md5\s*\(/i)
    expect(mo[12]?.expr).toMatch(/lot_number/i)
    expect(mo[12]?.expr).toMatch(/count\(\*\)\s+over\s*\(/i)
    expect(sql).toMatch(/group\s+by\s+t\.org,\s*t\.order_no,\s*t\.item_code,\s*coalesce\(t\.item_grade_num,\s*0\),\s*coalesce\(nullif\(t\.lot_number,\s*''\),\s*''\)/i)
  })

  it('★ 出库时间 = 源单审核时间（#3307）：MO 取 max(t.audit_time)、WO 取 w.audit_time，都排在 order_time 之后', () => {
    const sql = buildFaceSql({ overrides: [] })
    const { mo, wo } = unionBranchColumns(sql)
    expect(mo[6]?.name).toBe('order_time')
    expect(mo[7]?.name).toBe('order_out_time')
    // 与 order_time 同一聚合形态（一单内各行同值；max 只是取一个）
    expect(mo[6]?.expr).toMatch(/max\(t\.create_time\)\s+as\s+order_time/i)
    expect(mo[7]?.expr).toMatch(/max\(t\.audit_time\)\s+as\s+order_out_time/i)
    expect(wo[6]?.name).toBe('create_time')
    expect(wo[7]?.name).toBe('order_out_time')
    expect(wo[7]?.expr).toMatch(/m\.audit_time\s+as\s+order_out_time/i)
    // WO 的源列经 wo_mapped CTE 透出：CTE 必须把 audit_time 选出来
    expect(sql).toMatch(/w\.create_time,\s*w\.audit_time/)
    // 口径是人裁的「审核时间」——别顺手写回制单时间
    expect(mo[7]?.expr).not.toMatch(/create_time/)
  })

  it('★ 重放 #3022 的 WO 错位分支（lot_no/item_unit 插在 line_key 之前）⇒ 判据必红', () => {
    const fixed = buildFaceSql({ overrides: [] })
    const buggy = fixed.replace(
      /m\.item_code,\s*m\.item_name,\s*m\.lot_number\s+as\s+lot_no,\s*m\.item_unit,\s*m\.order_detail_num::text\s+as\s+line_key,/,
      'm.item_code, m.item_name, m.order_detail_num::text as line_key, m.lot_number as lot_no, m.item_unit,',
    )
    expect(buggy).not.toBe(fixed)
    const issues = unionAlignmentIssues(buggy)
    expect(issues.length).toBeGreaterThan(0)
    expect(issues.join('\n')).toContain('WO 分支列序不符')
  })

  it('★ override 走字面量 VALUES，整条 SQL 不带任何绑定参数（pg_duckdb 拒绝带参数的查询）', () => {
    // 2026-12-18 生产实测（run 92274）：对照表第一次有了行 ⇒ 旧实现走 `unnest($1::text[], $2::text[])`
    // + 绑定参数 ⇒ `(PGDuckDB/CreatePlan) Not implemented Error: Could not convert DuckDB type:
    // UNKNOWN to Postgres type` ⇒ 取价面整步失败。对照表此前恒空，这条分支从未在生产跑通过。
    const withOv = buildFaceSql({
      overrides: [
        { clientFid: '003120990000250', storeCode: 'X003120990000250' },
        { clientFid: 'CF-2', storeCode: '凤庆01' },
      ],
    })
    expect(withOv).toContain(
      `(values ('003120990000250', 'X003120990000250'), ('CF-2', '凤庆01')) as ov(client_fid, store_code)`)
    expect(withOv).toContain('on ov.client_fid = w.client_fid')
    expect(withOv).not.toMatch(/\$\d+/)
    // 对照 join 的改动不许牵动 union 的列对齐
    expect(unionAlignmentIssues(withOv)).toEqual([])

    // 空对照：恒假 join，同样不带参数
    const withoutOv = buildFaceSql({ overrides: [] })
    expect(withoutOv).toContain('where false')
    expect(withoutOv).not.toMatch(/\$\d+/)
    expect(unionAlignmentIssues(withoutOv)).toEqual([])
  })

  it('★ 对照表的值过不了白名单 ⇒ 抛（不拼进 SQL、不静默丢）：这条 SQL 内联字面量，白名单就是注入面', () => {
    for (const bad of ["a'b", 'a\\b', 'a b', 'a;b', '', 'x'.repeat(65), 'a,b']) {
      expect(() => buildFaceSql({ overrides: [{ clientFid: 'CF', storeCode: bad }] }), `store_code=${JSON.stringify(bad)}`)
        .toThrow(/对照表的值不合法/)
      expect(() => buildFaceSql({ overrides: [{ clientFid: bad, storeCode: 'X1' }] }), `client_fid=${JSON.stringify(bad)}`)
        .toThrow(/对照表的值不合法/)
    }
  })
})

describe('publish-dims 门店维跨账套唯一键（#3321）', () => {
  it('★ dim_branch 不再跨账套按裸 code 去重：键 = system_book:源编码，branch_code 保留源编码', () => {
    const sql = buildBranchPublishSql()
    // 不能退回 distinct on (org, code) —— 那会把 64188 撞名门店折叠掉
    expect(sql).not.toMatch(/distinct\s+on\s*\(org\s*,\s*code\)/i)
    expect(sql).toMatch(/distinct\s+on\s*\(org\s*,\s*system_book\s*,\s*code\)/i)
    expect(sql).toMatch(/system_book\s*\|\|\s*':'\s*\|\|\s*code\s+as\s+code/i)
    expect(sql).toMatch(/\bcode\s+as\s+branch_code/i)
    expect(sql).toMatch(/order\s+by\s+org\s*,\s*system_book\s*,\s*code/i)
  })

  it('★ 取价面 store_code 走 canonical key：MO 与 WO 名称匹配都带账套前缀', () => {
    const sql = buildFaceSql({ overrides: [] })
    expect(sql).toMatch(/max\(b\.system_book\s*\|\|\s*':'\s*\|\|\s*b\.code\)\s+as\s+store_code/i)
    // WO 名称匹配的两处子查询（store_code / store_name 的 from 相同）都返回 canonical key
    const matches = sql.match(/select b\.system_book\s*\|\|\s*':'\s*\|\|\s*b\.code from staging\.stg_lemeng_client/gi) ?? []
    expect(matches.length).toBe(1)
    expect(sql).not.toMatch(/max\(b\.code\)\s+as\s+store_code/i)
    expect(sql).not.toMatch(/select b\.code from staging\.stg_lemeng_client/i)
  })

  it('对照表白名单允许普通对照使用 canonical store_code（账套:源编码）', () => {
    const sql = buildFaceSql({ overrides: [{ clientFid: 'CF-2', storeCode: '3120:永仁01' }] })
    expect(sql).toContain("('CF-2', '3120:永仁01')")
    for (const bad of ["a'b", 'a\b', 'a b', 'a;b', '']) {
      expect(() => buildFaceSql({ overrides: [{ clientFid: 'CF', storeCode: bad }] })).toThrow(/对照表的值不合法/)
    }
  })
})

/** 拆出取价面 insert 的三处列名与参数序：列清单 / select / unnest 别名 / `$n`。 */
function insertColumnLists(sql: string): { cols: string[]; select: string[]; alias: string[]; params: number[] } {
  const cols = sql.slice(sql.indexOf('(') + 1, sql.indexOf(')')).split(',').map((s) => s.trim())
  const select = sql
    .slice(sql.indexOf('select') + 'select'.length, sql.indexOf('from unnest'))
    .split(',')
    .map((s) => s.trim().replace(/^t\./, ''))
  const alias = sql.slice(sql.lastIndexOf('t(') + 2, sql.lastIndexOf(')')).split(',').map((s) => s.trim())
  const params = [...sql.matchAll(/\$(\d+)::/g)].map((m) => Number(m[1]))
  return { cols, select, alias, params }
}

/** AS-00000056 挂的那张调出单的行形状（审核 16:48:26，制单 16:26:13）。 */
const FACE_ROW = {
  org: 'shanhaiyiguo-org', source: 'transfer', store_code: 'S1', store_name: '测试门店',
  order_no: 'MO3120992612160053', order_bizday: '2026-12-16', order_time: '2026-12-16 16:26:13',
  order_out_time: '2026-12-16 16:48:26',
  item_code: 'FT140059', item_name: '越南干尧榴莲-A级', lot_no: '2026121614白2带', item_unit: '公斤',
  line_key: '0', quantity: '32', money: '116000', price_minor: '3625',
}

describe('publish-dims 取价面 insert 四处对齐（#3307）', () => {
  it('列清单 / select / unnest 别名同名同序，$n 从 1 连续到列数', () => {
    const { cols, select, alias, params } = insertColumnLists(buildFaceInsertSql())
    expect(cols.length).toBeGreaterThan(0)
    expect(select).toEqual(cols)
    expect(alias).toEqual(cols)
    expect(params).toEqual(cols.map((_, i) => i + 1))
  })

  it('列数组按 insert 列序一一对应（每列取到的就是行上同名字段的值）', () => {
    const { cols } = insertColumnLists(buildFaceInsertSql())
    const arrays = faceInsertArrays([FACE_ROW])
    expect(arrays).toHaveLength(cols.length)
    const byName = Object.fromEntries(cols.map((c, i) => [c, arrays[i]![0]]))
    expect(byName).toEqual({
      org: 'shanhaiyiguo-org', source: 'transfer', store_code: 'S1', store_name: '测试门店',
      order_no: 'MO3120992612160053', order_bizday: '2026-12-16', order_time: '2026-12-16 16:26:13',
      order_out_time: '2026-12-16 16:48:26',
      item_code: 'FT140059', item_name: '越南干尧榴莲-A级', lot_no: '2026121614白2带', item_unit: '公斤',
      line_key: '0', quantity: 32, money: 116000, price_minor: 3625,
    })
  })

  it('★ 出库时间进 insert：order_out_time 紧跟 order_time，四处仍然同名同序', () => {
    const { cols, select, alias, params } = insertColumnLists(buildFaceInsertSql())
    expect(cols[6]).toBe('order_time')
    expect(cols[7]).toBe('order_out_time')
    expect(select).toEqual(cols)
    expect(alias).toEqual(cols)
    expect(params).toEqual(cols.map((_, i) => i + 1))
  })

  it('★ 列数组里出库时间取的是行上的 order_out_time（不是 order_time）', () => {
    const { cols } = insertColumnLists(buildFaceInsertSql())
    const arrays = faceInsertArrays([FACE_ROW, { ...FACE_ROW, order_out_time: null }])
    expect(arrays).toHaveLength(cols.length)
    expect(arrays[cols.indexOf('order_out_time')]).toEqual(['2026-12-16 16:48:26', null])
    expect(arrays[cols.indexOf('order_time')]).toEqual(['2026-12-16 16:26:13', '2026-12-16 16:26:13'])
  })
})

/** 生产事故行（issue #3022 的 detail：WO3120992411010076 / FT050007 / line_key=个）。 */
function woRow(over: Partial<Record<string, string>> = {}) {
  return {
    org: 'shanhaiyiguo-org',
    source: 'wholesale',
    order_no: 'WO3120992411010076',
    item_code: 'FT050007',
    line_key: '1',
    ...over,
  }
}

function moRow(over: Partial<Record<string, string>> = {}) {
  return {
    org: 'shanhaiyiguo-org',
    source: 'transfer',
    order_no: 'MO3120992411010001',
    item_code: 'FT050007',
    line_key: '0',
    ...over,
  }
}

describe('publish-dims 取价面主键重复归因硬闸（#3255）', () => {
  it('唯一主键 ⇒ 判定 0 重复，assertFaceKeysUnique 不抛', () => {
    const rows = [woRow(), woRow({ line_key: '2' }), moRow()]
    expect(findDuplicateFaceKeys(rows)).toEqual({
      duplicateGroupCount: 0,
      duplicateRowCount: 0,
      groupsBySources: {},
      samples: [],
    })
    expect(() => assertFaceKeysUnique(rows)).not.toThrow()
  })

  it('★ 复现 #3022：同单同商品 WO 两行 line_key 都错位成「个」⇒ 报 wholesale 重复并拒绝写入', () => {
    const rows = [woRow({ line_key: '个' }), woRow({ line_key: '个' })]
    const dup = findDuplicateFaceKeys(rows)
    expect(dup.duplicateGroupCount).toBe(1)
    expect(dup.duplicateRowCount).toBe(2)
    expect(dup.groupsBySources).toEqual({ wholesale: 1 })
    expect(() => assertFaceKeysUnique(rows)).toThrow(
      /dim_settlement_order_line 主键.*重复 1 组.*wholesale=1.*\(shanhaiyiguo-org, WO3120992411010076, FT050007, 个\) ×2/,
    )
  })

  it('transfer 侧重复归因给 MO 聚合失效', () => {
    const rows = [moRow(), moRow()]
    expect(() => assertFaceKeysUnique(rows)).toThrow(/transfer=1/)
  })

  it('MO/WO 单号空间相撞（混合 source）单独归因', () => {
    const rows = [woRow(), moRow({ order_no: 'WO3120992411010076', line_key: '1' })]
    const dup = findDuplicateFaceKeys(rows)
    expect(dup.groupsBySources).toEqual({ 'transfer+wholesale': 1 })
    expect(() => assertFaceKeysUnique(rows)).toThrow(/transfer\+wholesale=1/)
  })

  it('重复组多于 10 时 samples 只截前 10（不让错误日志无限膨胀），但总数准', () => {
    const rows = []
    for (let i = 0; i < 12; i += 1) {
      rows.push(woRow({ line_key: String(i + 1) }), woRow({ line_key: String(i + 1) }))
    }
    const dup = findDuplicateFaceKeys(rows)
    expect(dup.duplicateGroupCount).toBe(12)
    expect(dup.duplicateRowCount).toBe(24)
    expect(dup.samples).toHaveLength(10)
  })
})

describe('publish-dims 取价面查重内存回归（#3273，125 万行 OOM）', () => {
  it('★ 32 位哈希碰撞不误报重复（慢路径按原文精确复核）', () => {
    // line_key=992488 与 1572784 在当前 32 位哈希下同值（2008677727），但不是同一主键。
    const collidingUnique = [moRow({ line_key: '992488' }), moRow({ line_key: '1572784' })]
    expect(findDuplicateFaceKeys(collidingUnique)).toEqual({
      duplicateGroupCount: 0,
      duplicateRowCount: 0,
      groupsBySources: {},
      samples: [],
    })
    expect(() => assertFaceKeysUnique(collidingUnique)).not.toThrow()

    // 同一碰撞集合里再放一条真重复：只报真重复那组，不把碰撞行算进来。
    const withDup = [...collidingUnique, moRow({ line_key: '992488' })]
    const dup = findDuplicateFaceKeys(withDup)
    expect(dup.duplicateGroupCount).toBe(1)
    expect(dup.duplicateRowCount).toBe(2)
    expect(dup.groupsBySources).toEqual({ transfer: 1 })
  })

  it('★ 125 万唯一主键行在 1024MB 堆上限下不 OOM（旧实现全量 Map+Set 会 exit 134）', () => {
    const moduleUrl = new URL('./publish-dims.mjs', import.meta.url).href
    const childSource = `
import { assertFaceKeysUnique } from ${JSON.stringify(moduleUrl)}
const n = 1254067
const org = 'shanhaiyiguo-org'
const rows = new Array(n)
for (let i = 0; i < n; i += 1) {
  const isWo = i >= 1038731
  const k = isWo ? i - 1038731 : i
  rows[i] = {
    org,
    source: isWo ? 'wholesale' : 'transfer',
    store_code: isWo ? String(1000 + (k % 137)) : String(2000 + (k % 91)),
    store_name: '门店' + (k % 137),
    order_no: (isWo ? 'WO3120992411' : 'MO3120992411') + String(k).padStart(8, '0'),
    order_bizday: '2026-11-' + String(1 + (k % 28)).padStart(2, '0'),
    order_time: '2026-11-15 10:00:00',
    item_code: 'FT' + String(100000 + (k % 460000)).padStart(6, '0'),
    item_name: '商品名称' + (k % 460000),
    lot_no: 'L' + String(k % 100),
    item_unit: '个',
    line_key: isWo ? String(1 + (k % 5)) : '0',
    quantity: String(1 + (k % 3)),
    money: String((k % 500) + '.5'),
    price_minor: String((k % 50000) + 50),
    client_fid: isWo ? 'C' + String(k % 5000) : null,
  }
}
assertFaceKeysUnique(rows)
process.stdout.write('publish-dims-memory-ok rows=' + rows.length + '\\n')
`
    const res = spawnSync(
      process.execPath,
      ['--max-old-space-size=1024', '--input-type=module', '-e', childSource],
      { encoding: 'utf8', timeout: 120_000 },
    )
    expect(res.error).toBeUndefined()
    // 旧实现（每行 Map entry + Set + label）在 1024MB 上限下会以 exit 134 OOM 退出；
    // 新实现（Uint32Array 哈希预筛 + 慢路径精确复核）只多占约 5MB。
    expect(res.status, `${res.stderr}\n${res.stdout}`).toBe(0)
    expect(res.stdout).toContain('publish-dims-memory-ok rows=1254067')
  }, 120_000)
})
