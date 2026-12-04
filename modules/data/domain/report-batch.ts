// report-batch.ts — `/query/batch` 的**单次上限**与分片（一个事实源，服务端与渲染器共用）。
//
// 为什么要有这个文件（2026-12-04，issue #3124 真机缺陷）：
// 服务端 `queries.max(QUERY_BATCH_MAX)` 的本意是「批量 = 一页报表的形状」（R4 #2258，当时一个面板
// 一条查询）。多度量宽表（W1）之后**一个面板 = N 条查询**，一页报表的待查体轻易超过上限
// （目标看板：品牌表 7 列 + 战区门店表 8 列 = 15）⇒ 渲染器整批发出去被参数面 400 顶回，
// **整页数据面板全红**——而当时的测试替身对任意条数都回 ok，缺陷结构性不可见（AGENTS.md #11）。
//
// 分工：
//   · 上限留在服务端（它约束的是**单个请求**的仓库并发，不是通用并行查询接口）；
//   · 渲染器按**同一个常量**分片——常量只写一处，两端不可能漂移。
export const QUERY_BATCH_MAX = 12

/**
 * 按固定大小切片（保序；空输入 ⇒ 空数组；末片可短于 size）。
 * @param {readonly T[]} items
 * @param {number} size 正整数
 * @returns {T[][]}
 * @template T
 */
export function chunkOf<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`chunkOf: size 必须是正整数，收到 ${String(size)}`)
  }
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
