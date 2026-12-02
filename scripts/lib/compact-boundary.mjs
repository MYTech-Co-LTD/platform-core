// compact-boundary.mjs — 湖封版压缩读面的**编译期边界**（纯函数，2026-12-02）。
//
// dbt 侧的镜像在 `dbt/macros/compact_state.sql`。两侧**不能共享代码**（SQL/Jinja vs JS），
// 但必须共享**同一套规则**——改动任何一侧时同步另一侧，并跑
// `scripts/lib/compact-boundary.test.ts`。
//
// ## 这套规则修的是什么（2026-12-02 生产事故）
//
// 1. **月初空 glob**：热腿原来只按 `tail_prefix` 单月裁路径（`bizday=2026-12-*`）。而
//    member_summary 采集 `${date-1d}`，每月第一个日文件要到次月 2 日 09:52 CST 才落湖
//    ⇒ 每月 1 日整个视图 `IO Error: No files found that match the pattern`（规划期报错，
//    SQL 层 catch 不到）。**修法**：热腿 glob 必须至少覆盖一个**恒存在**的月份。本实现选
//    「上一年同月」作锚（跨年时 pattern 精确且只多读一个月）；锚月不在已压月份集合里时
//    （源上线不足一年）退回**边界月**（它是压缩的输入，parity 已核过，必然有原始文件）。
// 2. **重建滞后双计**：冷腿 glob 是 `_MONTH/v=<sha>/**`，没有上界。索引前进后，旧编译的视图
//    会把新压进来的月份读进冷腿，同时热腿还在读该月日文件 ⇒ 同一批数据两遍。**修法**：
//    冷腿按编译期边界加 `bizday <= boundary_end` 上界；热腿从 `boundary_end + 1 天` 起。
//    两腿行级严格互补（同一逻辑日只由一条腿提供）。
//
// ## 为什么热腿 glob 用「逐字符字符类」而不是月份枚举
//
// DuckDB/S3 的 glob 支持 `[...]`（仓内先例：`dbt/macros/window_read_parquet.sql` 的
// `2026-1[01]-*`），但不支持 `{a,b}` 或按序的「月份区间」。给定连续的月份集合
// `[2026-11, 2026-12]`，逐位取并集得到 `2026-1[12]`——对**同年的连续月份**是精确的
// （`09`/`10` 这种跨十位会因 00/19 是非法月而仍然精确）；跨年时位并集会放大成
// 笛卡尔积，故跨年不把边界月塞进集合，而用「上一年同月」当锚（见上）。
//
// ⚠️ **GC 前提前置**：热腿的非空依赖「已压月的原始文件仍在湖里」。spec §8 的原始文件 GC
// 落地时，必须同时落一个**恒存在的哨兵对象**（或保留一个锚月），否则月初会重新变成空 glob。
// 本文件不制造这个前提，只把依赖写在这里。

import { shanghaiToday } from './time-semantics.mjs'

const YM_RE = /^(\d{4})-(\d{2})$/

/**
 * 解析 `YYYY-MM`。非法即抛（拼进 SQL/路径的月份必须先校验）。
 * @param {string} ym
 * @returns {{ y: number, m: number }}
 */
export function parseYm(ym) {
  const match = YM_RE.exec(ym)
  if (!match) throw new Error(`compact-boundary: 非法月份 ${JSON.stringify(ym)}`)
  const y = Number(match[1])
  const m = Number(match[2])
  if (m < 1 || m > 12) throw new Error(`compact-boundary: 非法月份 ${JSON.stringify(ym)}`)
  return { y, m }
}

/**
 * 月份序号（`y*12 + m-1`），用于加减与比较。
 * @param {string} ym
 * @returns {number}
 */
export function monthIndex(ym) {
  const { y, m } = parseYm(ym)
  return y * 12 + (m - 1)
}

/**
 * 序号 → `YYYY-MM`。
 * @param {number} index
 * @returns {string}
 */
export function fromMonthIndex(index) {
  const y = Math.floor(index / 12)
  const m = (index % 12) + 1
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`
}

/**
 * 月份平移（n 可为负）。
 * @param {string} ym
 * @param {number} n
 * @returns {string}
 */
export function addMonths(ym, n) {
  return fromMonthIndex(monthIndex(ym) + n)
}

/**
 * 闭区间月份列表 `[from..to]`；`from > to` 返回空数组。
 * @param {string} from
 * @param {string} to
 * @returns {string[]}
 */
export function monthRange(from, to) {
  const a = monthIndex(from)
  const b = monthIndex(to)
  const out = []
  for (let i = a; i <= b; i += 1) out.push(fromMonthIndex(i))
  return out
}

/**
 * `YYYY-MM` 的首日 `YYYY-MM-01`。
 * @param {string} ym
 * @returns {string}
 */
export function monthStart(ym) {
  return `${ym}-01`
}

/**
 * `YYYY-MM` 的末日（自然月长度，含闰年 2 月）。
 * @param {string} ym
 * @returns {string}
 */
export function monthEnd(ym) {
  const { y, m } = parseYm(ym)
  // Date.UTC 的 day=0 回到上个月最后一天。月份从 1 起算，故传 m（不是 m-1）。
  const d = new Date(Date.UTC(y, m, 0))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/**
 * 下一个月。
 * @param {string} ym
 * @returns {string}
 */
export function nextMonth(ym) {
  return addMonths(ym, 1)
}

/**
 * 月份集合 → 单条 glob 的「年-月」段（逐字符并集）。
 * 例：`['2026-11','2026-12']` → `'2026-1[12]'`。
 * @param {string[]} months
 * @returns {string}
 */
export function hotMonthGlob(months) {
  if (months.length === 0) throw new Error('compact-boundary: hotMonthGlob 需要至少一个月')
  let out = ''
  for (let pos = 0; pos < 7; pos += 1) {
    if (pos === 4) {
      out += '-'
      continue
    }
    const chars = [...new Set(months.map((m) => m[pos]))].sort()
    out += chars.length === 1 ? chars[0] : `[${chars.join('')}]`
  }
  return out
}

/**
 * 热腿要覆盖的月份集合。
 *
 * - 常态：`[tail .. current]`（`tail = boundary + 1`），外加**上一年同月**当锚
 *   （锚月全部在已压月份集合里时才用；它保证月初 glob 非空，且跨年时 pattern 精确）。
 * - 源上线不足一年（锚月没有已压行）⇒ 退回把**边界月**塞进集合（压缩的输入，必然有原始文件）。
 *
 * @param {{ boundaryYm: string, currentYm: string, okYm: string[] }} a
 * @returns {string[]}
 */
export function hotMonths({ boundaryYm, currentYm, okYm }) {
  const tail = nextMonth(boundaryYm)
  const base = monthRange(tail, currentYm)
  const anchors = monthRange(addMonths(tail, -12), addMonths(currentYm, -12))
  const ok = new Set(okYm)
  const anchorsAllOk = anchors.every((m) => ok.has(m))
  return anchorsAllOk ? [...base, ...anchors] : [boundaryYm, ...base]
}

/**
 * 编译期状态（`compact_state` 的纯函数核）。字段与 dbt 宏返回的 dict 逐字对应：
 * `enabled / sha / boundary / boundary_end / tail_prefix / hot_start / hot_months`。
 *
 * 失效方向（安全侧）：索引缺失 / 无 ok 行 / 边界不是**已封月**（索引声称当月或未来月已压）
 * ⇒ `enabled=false`，模型退化为**单腿读原始**（慢但正确）。
 *
 * @param {{ ym?: string|null, sha?: string|null, okYm?: string[], now?: Date }} a
 * @returns {{ enabled: boolean, sha: string, boundary: string, boundary_end: string, tail_prefix: string, hot_start: string, hot_months: string }}
 */
export function compactStateFromRow({ ym, sha, okYm = [], now = new Date() }) {
  const disabled = {
    enabled: false,
    sha: '',
    boundary: '1900-01-01',
    boundary_end: '9999-12-31',
    tail_prefix: '',
    hot_start: '1900-01-01',
    // 未启用时热腿 = 全史原始 glob（`bizday=*-*`），与旧实现里 `bizday=-*`（空 glob）不同：
    // 后者会让「索引不可用」这条 fail-safe 退路本身报 `No files found`。
    hot_months: '*',
  }
  if (!ym || !sha) return disabled
  try {
    parseYm(ym)
  } catch {
    return disabled
  }
  const currentYm = shanghaiToday(now).slice(0, 7)
  // 边界必须是**已封月**：索引若声称当月/未来月已压，冷腿会与热腿重叠（或读到半写的月）
  // ⇒ 关掉冷腿，退单腿原始。
  if (monthIndex(ym) >= monthIndex(currentYm)) return disabled

  const tail = nextMonth(ym)
  return {
    enabled: true,
    sha,
    boundary: monthStart(ym),
    boundary_end: monthEnd(ym),
    tail_prefix: tail,
    hot_start: monthStart(tail),
    hot_months: hotMonthGlob(hotMonths({ boundaryYm: ym, currentYm, okYm: okYm.length ? okYm : [ym] })),
  }
}
