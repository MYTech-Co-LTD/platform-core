// scripts/refresh-baseline.test.ts — 刷新基线 CLI 的参数面（纯函数；重放/写库归真机）。
import { describe, expect, it } from 'vitest'
import { isAdditiveMetric, parseArgs } from './refresh-baseline.mjs'

describe('refresh-baseline parseArgs', () => {
  it('--key value 与 --key=value 等价；--write 是开关；--ids 支持逗号列表', () => {
    expect(parseArgs(['--org', 'acme', '--ids', '7,12', '--by', 'alice', '--reason', '数据回填', '--write']))
      .toEqual({ org: 'acme', ids: [7, 12], by: 'alice', reason: '数据回填', write: true })
    expect(parseArgs(['--org=acme', '--ids=7', '--by=b', '--reason=r']))
      .toEqual({ org: 'acme', ids: [7], by: 'b', reason: 'r', write: false })
  })

  it('--org / --ids / --by / --reason 全必填；ids 必须是正整数', () => {
    expect(() => parseArgs([])).toThrow(/--org/)
    expect(() => parseArgs(['--org', 'acme', '--by', 'b', '--reason', 'r'])).toThrow(/--ids/)
    for (const bad of ['0', '-1', '1.5', 'a', '1,,2', '1,']) {
      expect(() => parseArgs(['--org', 'acme', '--ids', bad, '--by', 'b', '--reason', 'r'])).toThrow(/--ids/)
    }
    expect(() => parseArgs(['--org', 'acme', '--ids', '7', '--reason', 'r'])).toThrow(/--by/)
    expect(() => parseArgs(['--org', 'acme', '--ids', '7', '--by', 'b'])).toThrow(/--reason/)
  })

  it('未知键 / 缺值 / 位置参数 ⇒ 抛错（不静默忽略拼错）', () => {
    expect(() => parseArgs(['--org', 'acme', '--ids', '7', '--by', 'b', '--reason', 'r', '--bogus', 'x']))
      .toThrow(/未知参数/)
    expect(() => parseArgs(['--org', 'acme', '--ids'])).toThrow(/缺值/)
    expect(() => parseArgs(['org=acme'])).toThrow(/无法识别/)
  })
})

describe('refresh-baseline isAdditiveMetric（截断时能不能改走显式合计）', () => {
  /** 只回答 metrics 查询的假池；返回给定行。 */
  const poolOf = (row: Record<string, unknown> | null) => ({
    query: async (sql: string, params?: unknown[]) => {
      expect(sql).toContain('data.metrics')
      expect(params).toEqual(['m:x', 'acme'])
      return { rows: row === null ? [] : [row] }
    },
  })

  it('totalable=true ⇒ 可加，允许合计基线', async () => {
    await expect(isAdditiveMetric(poolOf({ totalable: true, is_ratio: false }), 'acme', 'm:x')).resolves.toBe(true)
  })

  it('ratio 非空 ⇒ 可合计（Σ分子/Σ分母）', async () => {
    await expect(isAdditiveMetric(poolOf({ totalable: false, is_ratio: true }), 'acme', 'm:x')).resolves.toBe(true)
  })

  it('既不可加也不是比率 ⇒ 拒绝（去重计数求合计是错数）', async () => {
    await expect(isAdditiveMetric(poolOf({ totalable: false, is_ratio: false }), 'acme', 'm:x')).resolves.toBe(false)
  })

  it('指标不存在 ⇒ 保守判否（不猜）', async () => {
    await expect(isAdditiveMetric(poolOf(null), 'acme', 'm:x')).resolves.toBe(false)
  })
})
