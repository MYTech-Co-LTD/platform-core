// hierarchy.test.ts — 层级树拼装纯函数（P2，#3123）。
import { describe, expect, it } from 'vitest'
import { flattenVisible, hierarchyTreeOf, missingDimsOf } from './hierarchy'
import type { HierarchyTablePanel } from '../../domain/report-spec'

const measures = (p: string) => [
  { metricId: `${p}:sale`, label: '销售金额', format: 'currency' as const },
  { metricId: `${p}:rate`, label: '销售完成率', format: 'percent' as const },
]
const panel: HierarchyTablePanel = {
  chart: 'hierarchy_table', title: '门店战区', args: {}, span: 24, timeScoped: true,
  levels: [
    { level: 'war_zone', dims: ['region_l1'], measures: measures('wz'), sortBy: 1 },
    { level: 'region_l2', dims: ['region_l1', 'region_name'], measures: measures('rl'), sortBy: 1 },
    { level: 'store', dims: ['region_l1', 'region_name', 'system_book', 'branch_num'], measures: measures('st') },
  ],
}

const ok = (columns: string[], rows: unknown[][]) => ({ kind: 'ok' as const, columns, rows, truncated: false })
const wz = ok(['region_l1', '销售金额', '销售完成率'], [
  ['东部战区', '100', 0.5], ['西部战区', '80', 0.9], ['南部战区', null, null],
])
const rl = ok(['region_l1', 'region_name', '销售金额', '销售完成率'], [
  ['东部战区', '东部一区', '60', 0.6], ['东部战区', '东部二区', '40', 0.4],
  ['西部战区', '西部一区', '80', 0.9], ['其它战区', '游离小区', '5', 0.1],
])
const st = ok(['region_l1', 'region_name', 'system_book', 'brand_name', 'branch_num', 'branch_name', '销售金额', '销售完成率'], [
  ['东部战区', '东部一区', '3120', '熊喵鲜生', '1', '一店', '60', 0.6],
  ['东部战区', '东部一区', '64188', '另一品牌', '1', '同名店', null, null],
])

describe('hierarchyTreeOf', () => {
  it('★ 只加载首层 ⇒ 只有根；节点名 = 本层自有维度，度量值按列 label 取，按 sortBy 降序、空值排末', () => {
    const tree = hierarchyTreeOf(panel, [wz, null, null])
    expect(tree.roots.map((n) => [n.label, n.values, n.children.length])).toEqual([
      ['西部战区', ['80', 0.9], 0],
      ['东部战区', ['100', 0.5], 0],
      ['南部战区', [null, null], 0],
    ])
    expect(tree.orphans).toEqual([])
  })

  it('★ 三层都加载 ⇒ 按父层维度值挂接；账套/品牌作为弱化前缀；孤儿单列不丢；同店号跨账套不撞键', () => {
    const tree = hierarchyTreeOf(panel, [wz, rl, st])
    const east = tree.roots.find((n) => n.label === '东部战区')!
    expect(east.children.map((n) => n.label)).toEqual(['东部一区', '东部二区'])
    const r1 = east.children[0]!
    expect(r1.children.map((n) => [n.label, n.tag, n.values[0]])).toEqual([
      ['一店', '熊喵鲜生', '60'],
      ['同名店', '另一品牌', null],
    ])
    expect(new Set(r1.children.map((n) => n.key)).size).toBe(2)
    expect(tree.orphans.map((o) => [o.depth, o.node.label])).toEqual([[1, '游离小区']])
  })

  it('某层结果为空集 ⇒ 该层无节点，父节点保持可展开（只是没有子行）', () => {
    const tree = hierarchyTreeOf(panel, [wz, ok(['region_l1', 'region_name', '销售金额', '销售完成率'], []), null])
    expect(tree.roots.every((n) => n.children.length === 0)).toBe(true)
  })
})

describe('flattenVisible / missingDimsOf', () => {
  it('★ 只走已展开的节点；深度即缩进层级', () => {
    const tree = hierarchyTreeOf(panel, [wz, rl, st])
    const eastKey = tree.roots.find((n) => n.label === '东部战区')!.key
    const flat = flattenVisible(tree, new Set([eastKey]))
    expect(flat.map((n) => [n.depth, n.label])).toEqual([
      [0, '西部战区'], [0, '东部战区'], [1, '东部一区'], [1, '东部二区'], [0, '南部战区'],
    ])
  })

  it('★ 返回结果缺维度列 ⇒ 点名缺失维（不把 undefined 拼进路径）', () => {
    expect(missingDimsOf(panel.levels[2]!, ok(['region_l1', 'value'], []))).toEqual(['region_name', 'system_book', 'branch_num'])
    expect(missingDimsOf(panel.levels[0]!, wz)).toEqual([])
  })
})
