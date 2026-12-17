// scripts/lemeng/publish-dims.test.ts — 取价面发布回归守卫（#3022 / #3023 主键冲突事故，#3255）。
//
// 不连库：守「2026-12-02 生产事故」这一类结构性回归——
//   ① MO `union all` WO 按**列位置**对齐：两分支的列序必须逐位一致，否则 WO 的
//      `line_key` 会取到单位（如「个」）⇒ 同单同商品多行撞主键
//      `dim_settlement_order_line_pkey (org, order_no, item_code, line_key)`；
//   ② 发布前必须显式检查主键重复并按 source 归因（wholesale=源侧 staging 重复、
//      transfer=MO 聚合失效、transfer+wholesale=单号空间相撞/列错位），**不静默去重**。
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { assertFaceKeysUnique, buildFaceSql, findDuplicateFaceKeys } from './publish-dims.mjs'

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

/** 期望列序（MO 分支输出名 / WO 分支输出名）。 */
const EXPECTED_MO = [
  'org', 'source', 'store_code', 'store_name', 'order_no', 'order_bizday', 'order_time',
  'item_code', 'item_name', 'lot_no', 'item_unit', 'line_key', 'quantity', 'money',
  'price_minor', 'client_fid',
]
const EXPECTED_WO = [
  'org', 'source', 'store_code', 'store_name', 'order_no', 'bizday', 'create_time',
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
    const sql = buildFaceSql({ hasOverride: false })
    expect(unionAlignmentIssues(sql)).toEqual([])
    const { mo, wo } = unionBranchColumns(sql)
    // 事故根因位：lot_no / item_unit / line_key 三列的源列映射。
    expect(wo[9]?.expr).toMatch(/m\.lot_number\s+as\s+lot_no/i)
    expect(wo[10]?.expr).toMatch(/m\.item_unit/i)
    expect(wo[11]?.expr).toMatch(/m\.order_detail_num::text\s+as\s+line_key/i)
    expect(mo[11]?.expr).toMatch(/item_grade_num/i)
    expect(mo[11]?.expr).toMatch(/as\s+line_key/i)
    // 2026-12-17：MO 按批次拆行（一行=一个批次）——lot_no 是单值（不再是「、」聚合），
    // 多批时 line_key 追加批次哈希；单批保持原 grade。
    expect(mo[9]?.expr).not.toMatch(/string_agg/i)
    expect(mo[9]?.expr).toMatch(/lot_number/i)
    expect(mo[11]?.expr).toMatch(/md5\s*\(/i)
    expect(mo[11]?.expr).toMatch(/lot_number/i)
    expect(mo[11]?.expr).toMatch(/count\(\*\)\s+over\s*\(/i)
    expect(sql).toMatch(/group\s+by\s+t\.org,\s*t\.order_no,\s*t\.item_code,\s*coalesce\(t\.item_grade_num,\s*0\),\s*coalesce\(nullif\(t\.lot_number,\s*''\),\s*''\)/i)
  })

  it('★ 重放 #3022 的 WO 错位分支（lot_no/item_unit 插在 line_key 之前）⇒ 判据必红', () => {
    const fixed = buildFaceSql({ hasOverride: false })
    const buggy = fixed.replace(
      /m\.item_code,\s*m\.item_name,\s*m\.lot_number\s+as\s+lot_no,\s*m\.item_unit,\s*m\.order_detail_num::text\s+as\s+line_key,/,
      'm.item_code, m.item_name, m.order_detail_num::text as line_key, m.lot_number as lot_no, m.item_unit,',
    )
    expect(buggy).not.toBe(fixed)
    const issues = unionAlignmentIssues(buggy)
    expect(issues.length).toBeGreaterThan(0)
    expect(issues.join('\n')).toContain('WO 分支列序不符')
  })

  it('override 参数化：有 override 时带 $1/$2 unnest，无 override 时恒假 join 且不引用参数', () => {
    const withOv = buildFaceSql({ hasOverride: true })
    const withoutOv = buildFaceSql({ hasOverride: false })
    expect(withOv).toContain('unnest($1::text[])')
    expect(withOv).toContain('unnest($2::text[])')
    expect(withoutOv).not.toContain('$1')
    expect(withoutOv).toContain('where false')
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
