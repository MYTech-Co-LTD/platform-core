// report-batch.test.ts — /query/batch 的上限常量与分片纯函数（issue #3124）。
//
// 判据：
//  · 上限是**一个事实源**：服务端 schema 与渲染器分片共用同一常量（改它 = 两端同时变）；
//  · 分片保序、末片可短；恰好等于上限 ⇒ 一片；上限 +1 ⇒ 两片（线上缺陷的边界值）；
//  · 非正整数 size 是编程错误 ⇒ 抛（不静默产出怪切片）。
import { describe, expect, it } from 'vitest'
import { QUERY_BATCH_MAX, chunkOf } from './report-batch'

describe('QUERY_BATCH_MAX', () => {
  it('★ 上限常量是 12（与 routes/query-batch.ts 的参数面同一处；改动必须两端同评审）', () => {
    expect(QUERY_BATCH_MAX).toBe(12)
  })
})

describe('chunkOf', () => {
  const seq = (n: number): number[] => Array.from({ length: n }, (_, i) => i)

  it('空输入 ⇒ 空数组（调用方据此短路，不发空请求）', () => {
    expect(chunkOf([], QUERY_BATCH_MAX)).toEqual([])
  })

  it('不超过上限 ⇒ 一片，逐字原样', () => {
    expect(chunkOf(seq(12), QUERY_BATCH_MAX)).toEqual([seq(12)])
    expect(chunkOf(seq(3), QUERY_BATCH_MAX)).toEqual([[0, 1, 2]])
  })

  it('★ 边界值：上限 +1 ⇒ 两片（12 + 1），保序、不丢不重', () => {
    const chunks = chunkOf(seq(13), QUERY_BATCH_MAX)
    expect(chunks.map((c) => c.length)).toEqual([12, 1])
    expect(chunks.flat()).toEqual(seq(13))
  })

  it('★ 线上形状：15 条 ⇒ 12 + 3；44 条 ⇒ 12×3 + 8', () => {
    expect(chunkOf(seq(15), QUERY_BATCH_MAX).map((c) => c.length)).toEqual([12, 3])
    expect(chunkOf(seq(44), QUERY_BATCH_MAX).map((c) => c.length)).toEqual([12, 12, 12, 8])
  })

  it('size 非正整数 ⇒ 抛（不静默产出空片/死循环）', () => {
    expect(() => chunkOf(seq(3), 0)).toThrow(/正整数/)
    expect(() => chunkOf(seq(3), -1)).toThrow(/正整数/)
    expect(() => chunkOf(seq(3), 2.5)).toThrow(/正整数/)
  })
})
