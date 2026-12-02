// compact-boundary.test.ts — 湖封版压缩读面边界计算的纯函数单测（2026-12-02）。
//
// 这份测试钉的是 `dbt/macros/compact_state.sql` 的**同一套规则**（宏是 Jinja，CI 没有 dbt
// 运行时；两侧同步维护，改动任一侧都要让这里继续绿）。
//
// 2026-12-01 生产事故的两条判据：
//   ① 月初热腿 glob 必然非空（至少覆盖一个「已压月」——它的原始文件是压缩的输入，必然存在）；
//   ② 冷腿上界（boundary_end）与热腿下界（hot_start）严格互补，同一逻辑日不被读两遍。
import { describe, expect, it } from 'vitest'
import {
  addMonths, compactStateFromRow, fromMonthIndex, hotMonthGlob, hotMonths,
  monthEnd, monthIndex, monthRange, monthStart, nextMonth, parseYm,
} from './compact-boundary.mjs'

/** 2026-12-02 02:30 CST（= 2026-12-01T18:30Z）——事故次日的 tables 档编译时刻。 */
const AT_0230_CST_DEC2 = new Date('2026-12-01T18:30:00Z')

/** member_summary 的已压月份（2024-11 … 2026-11，事故当天索引里最大 ok 月 = 2026-11）。 */
const OK_YM_MEMBER = monthRange('2024-11', '2026-11')

describe('compact-boundary · 月份原语', () => {
  it('parseYm 拒绝非法月份（拼进 SQL/路径前必须校验）', () => {
    expect(parseYm('2026-11')).toEqual({ y: 2026, m: 11 })
    for (const bad of ['2026-13', '2026-00', '2026-1', '202611', '']) {
      expect(() => parseYm(bad)).toThrow(/非法月份/)
    }
  })

  it('monthIndex / fromMonthIndex 互为逆运算，跨年连续', () => {
    expect(fromMonthIndex(monthIndex('2026-12'))).toBe('2026-12')
    expect(monthIndex('2027-01') - monthIndex('2026-12')).toBe(1)
    expect(addMonths('2026-12', 1)).toBe('2027-01')
    expect(addMonths('2026-01', -1)).toBe('2025-12')
    expect(addMonths('2026-11', -12)).toBe('2025-11')
  })

  it('monthRange 是闭区间；from > to 为空', () => {
    expect(monthRange('2025-11', '2026-02')).toEqual(['2025-11', '2025-12', '2026-01', '2026-02'])
    expect(monthRange('2026-02', '2026-01')).toEqual([])
  })

  it('monthEnd 按自然月长度（含闰年 2 月）', () => {
    expect(monthEnd('2026-11')).toBe('2026-11-30')
    expect(monthEnd('2026-12')).toBe('2026-12-31')
    expect(monthEnd('2026-01')).toBe('2026-01-31')
    expect(monthEnd('2024-02')).toBe('2024-02-29') // 闰年
    expect(monthEnd('2025-02')).toBe('2025-02-28')
  })

  it('monthStart / nextMonth', () => {
    expect(monthStart('2026-11')).toBe('2026-11-01')
    expect(nextMonth('2026-11')).toBe('2026-12')
    expect(nextMonth('2026-12')).toBe('2027-01')
  })
})

describe('compact-boundary · 热腿月份 glob（逐字符并集）', () => {
  it('同年相邻月：同十位精确，跨十位也精确（00/19 是非法月）', () => {
    expect(hotMonthGlob(['2026-11', '2026-12'])).toBe('2026-1[12]')
    expect(hotMonthGlob(['2026-01', '2026-02'])).toBe('2026-0[12]')
    expect(hotMonthGlob(['2026-09', '2026-10'])).toBe('2026-[01][09]')
    expect(hotMonthGlob(['2026-10', '2026-11', '2026-12'])).toBe('2026-1[012]')
  })

  it('跨年：字符类会放大成笛卡尔积（所以跨年不把边界月塞进集合，改用「上一年同月」锚）', () => {
    expect(hotMonthGlob(['2025-12', '2026-01'])).toBe('202[56]-[01][12]')
    expect(hotMonthGlob(['2026-01', '2027-01'])).toBe('202[67]-01')
  })

  it('空集合是调用错误（否则会渲染出空 glob）', () => {
    expect(() => hotMonthGlob([])).toThrow(/至少一个月/)
  })
})

describe('compact-boundary · compactStateFromRow（事故场景 ym=2026-11）', () => {
  it('★ 2026-11 ⇒ boundary 2026-11-01 / tail 2026-12 / 热腿从 2026-12-01 起', () => {
    const cs = compactStateFromRow({
      ym: '2026-11', sha: 'e7aaf26b', okYm: OK_YM_MEMBER, now: AT_0230_CST_DEC2,
    })
    expect(cs).toMatchObject({
      enabled: true,
      sha: 'e7aaf26b',
      boundary: '2026-11-01',
      boundary_end: '2026-11-30',
      tail_prefix: '2026-12',
      hot_start: '2026-12-01',
    })
    // 热腿 = 2026-12 + 上一年同月 2025-12：月初 2026-12 还没文件时，2025-12 保证 glob 非空。
    expect(cs.hot_months).toBe('202[56]-12')
  })

  it('★ 冷/热行级边界严格互补（不留缝、不重叠）', () => {
    for (const ym of monthRange('2025-01', '2026-11')) {
      // 每条腿的「当月」都要有已压行，锚月才成立
      const okYm = monthRange('2024-01', ym)
      const now = new Date(`${nextMonth(ym)}-15T04:00:00Z`) // 次月 15 日上海 12:00
      const cs = compactStateFromRow({ ym, sha: 'x', okYm, now })
      expect(cs.enabled).toBe(true)
      // 冷腿末日 + 1 天 == 热腿首日（同一逻辑日只属于一条腿）
      const boundaryEndNext = new Date(`${cs.boundary_end}T00:00:00Z`)
      boundaryEndNext.setUTCDate(boundaryEndNext.getUTCDate() + 1)
      expect(boundaryEndNext.toISOString().slice(0, 10)).toBe(cs.hot_start)
      expect(cs.hot_start).toBe(`${nextMonth(ym)}-01`)
    }
  })

  it('★ 月初热腿 glob 必然覆盖一个「已压月」（= 该月原始文件在压缩时必然存在）', () => {
    // 遍历每个月的 1 日 02:30（CST）——热腿单月 glob 原本会在这里变成空 glob
    for (const ym of monthRange('2025-01', '2026-11')) {
      const currentYm = nextMonth(ym)
      const okYm = monthRange('2024-01', ym)
      const now = new Date(`${currentYm}-01T02:30:00+08:00`)
      const months = hotMonths({ boundaryYm: ym, currentYm, okYm })
      expect(months.some((m) => okYm.includes(m))).toBe(true)
      // 且 pattern 是一条非空的年-月段（4 位年 + '-' + 1–2 位月；月位可以是字符类）
      const cs = compactStateFromRow({ ym, sha: 'x', okYm, now })
      expect(cs.hot_months.length).toBeGreaterThan(0)
      expect(cs.hot_months).toMatch(/^\d{3}(\d|\[)/)
      expect(cs.hot_months).toContain('-')
    }
  })

  it('跨年（2026-12 → 2027-01）用「上一年 1 月」当锚，pattern 精确（不是 8 个月笛卡尔积）', () => {
    const okYm = monthRange('2024-11', '2026-12')
    const cs = compactStateFromRow({
      ym: '2026-12', sha: 'x', okYm, now: new Date('2027-01-15T04:00:00Z'),
    })
    expect(cs.hot_months).toBe('202[67]-01')
    expect(cs.hot_months).not.toContain('[01][12]')
  })

  it('源上线不足一年（锚月没有已压行）⇒ 退回边界月当锚', () => {
    const okYm = ['2026-11', '2026-12']
    const cs = compactStateFromRow({
      ym: '2026-12', sha: 'x', okYm, now: new Date('2027-01-15T04:00:00Z'),
    })
    expect(cs.hot_months).toBe('202[67]-[01][12]')
    expect(hotMonths({ boundaryYm: '2026-12', currentYm: '2027-01', okYm })).toContain('2026-12')
  })

  it('索引声称边界是当月/未来月 ⇒ 关冷腿（fail-safe，退单腿原始）', () => {
    for (const ym of ['2026-12', '2027-01']) {
      const cs = compactStateFromRow({
        ym, sha: 'x', okYm: [ym], now: new Date('2026-12-15T04:00:00Z'), // 上海 2026-12-15
      })
      expect(cs.enabled).toBe(false)
      // 未启用时热腿是全史原始 glob —— 不是旧的 `bizday=-*`（那本身是空 glob）
      expect(cs.hot_months).toBe('*')
      expect(cs.hot_start).toBe('1900-01-01')
      expect(cs.boundary_end).toBe('9999-12-31')
    }
  })

  it('索引缺失/无行/坏值 ⇒ enabled=false，且退路是合法的全史 glob', () => {
    for (const args of [{}, { ym: null, sha: null }, { ym: '2026-13', sha: 'x' }, { ym: '2026-11', sha: '' }]) {
      const cs = compactStateFromRow({ ...args, now: AT_0230_CST_DEC2 })
      expect(cs.enabled).toBe(false)
      expect(cs.hot_months).toBe('*')
    }
  })
})
