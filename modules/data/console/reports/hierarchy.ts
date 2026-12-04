// hierarchy.ts — 层级树的拼装（P2，spec 2026-12-04-goal-dashboard-p2-hierarchy-design.md）。
//
// 纯函数、无 IO：输入是各层**已经合并好**的多度量结果（列 = [维度…, 含服务端插入的标签列…, 各度量 label…]），
// 输出是一棵可折叠的树。三条纪律：
//  · **零算术**：每格的数逐字来自它自己那次 /query；比率是本层 ratio 指标在服务端算好的；
//  · 父子匹配 = 「父层 dims 在两行上的取值相等」，不依赖任何 id 之外的隐含关系；
//  · 挂不上父节点的行**不丢**：单列进 orphans，由组件显式呈现（「未归入上级」），不静默吞掉。
import type { HierarchyLevel, HierarchyTablePanel } from '../../domain/report-spec'
import type { OkResult } from '../../domain/report-view-result'

/** 键列 → 展示名列（与 `domain/dimension-labels.ts` 的插入规则同源：标签紧跟键列）。 */
const LABEL_COLUMN_OF: Readonly<Record<string, string>> = {
  system_book: 'brand_name',
  branch_num: 'branch_name',
  region_id: 'region_name',
}

export interface HierarchyNode {
  /** 全局唯一：层下标 + 各层维度值自上而下拼接。 */
  key: string
  depth: number
  /** 节点名 = 本层最后一个自有维度的展示值。 */
  label: string
  /** 其余自有维度（如品牌/账套）的展示值，渲染成弱化前缀。 */
  tag: string
  /** 各度量的原始值（与 `levels[depth].measures` 同序；缺 = null）。 */
  values: unknown[]
  children: HierarchyNode[]
}

export interface HierarchyTree {
  roots: HierarchyNode[]
  orphans: Array<{ depth: number; node: HierarchyNode }>
}

const displayValue = (v: unknown): string => (v === null || v === undefined || v === '' ? '—' : String(v))

/** 本层结果缺哪些声明的维度列（缺维 ⇒ 该层不可拼树，调用方显式报错）。 */
export function missingDimsOf(level: HierarchyLevel, result: OkResult): string[] {
  return level.dims.filter((d) => !result.columns.includes(d))
}

/**
 * @param panel 只用 `levels`
 * @param results 下标 = 层下标；未加载 / 失败的层传 null（其行不出现，子层自然也拼不上）
 */
export function hierarchyTreeOf(
  panel: Pick<HierarchyTablePanel, 'levels'>,
  results: ReadonlyArray<OkResult | null>,
): HierarchyTree {
  const levels = panel.levels
  const roots: HierarchyNode[] = []
  const orphans: HierarchyTree['orphans'] = []
  /** 每层的「路径 → 节点」表（路径 = 本层 dims 的值）。 */
  const byPath: Array<Map<string, HierarchyNode>> = []

  for (let li = 0; li < levels.length; li++) {
    const r = results[li]
    const lv = levels[li]!
    const table = new Map<string, HierarchyNode>()
    byPath.push(table)
    if (r === null || r === undefined) continue
    const parentDims = li === 0 ? [] : levels[li - 1]!.dims
    const own = lv.dims.filter((d) => !parentDims.includes(d))
    const display = (d: string, row: unknown[]): string => {
      const labelCol = LABEL_COLUMN_OF[d]
      const ci = labelCol !== undefined && r.columns.includes(labelCol) ? r.columns.indexOf(labelCol) : r.columns.indexOf(d)
      return ci < 0 ? '—' : displayValue(row[ci])
    }
    for (const row of r.rows) {
      const path = lv.dims.map((d) => String(row[r.columns.indexOf(d)])).join('\u0000')
      let node = table.get(path)
      if (node === undefined) {
        node = {
          key: `${li}\u0001${path}`, depth: li,
          label: display(own[own.length - 1]!, row),
          tag: own.slice(0, -1).map((d) => display(d, row)).join(' / '),
          values: lv.measures.map(() => null),
          children: [],
        }
        table.set(path, node)
        if (li === 0) roots.push(node)
        else {
          const parentPath = parentDims.map((d) => String(row[r.columns.indexOf(d)])).join('\u0000')
          const parent = byPath[li - 1]!.get(parentPath)
          if (parent === undefined) orphans.push({ depth: li, node })
          else parent.children.push(node)
        }
      }
      lv.measures.forEach((m, mi) => {
        const ci = r.columns.indexOf(m.label ?? m.metricId)
        if (ci >= 0) node!.values[mi] = row[ci]
      })
    }
    // 同级排序：按声明的度量列降序，空值排末（legacy 的「按完成率从高到低」）。
    if (lv.sortBy !== undefined) {
      const score = (n: HierarchyNode): number => {
        const v = n.values[lv.sortBy!]
        const num = typeof v === 'number' ? v : Number(v)
        return v === null || v === undefined || v === '' || !Number.isFinite(num) ? -Infinity : num
      }
      const sortSiblings = (list: HierarchyNode[]): void => { list.sort((a, b) => score(b) - score(a)) }
      if (li === 0) sortSiblings(roots)
      else for (const parent of byPath[li - 1]!.values()) sortSiblings(parent.children)
    }
  }
  return { roots, orphans }
}

/** 可见行（深度优先）：只进入「已展开」的节点；返回顺序即渲染顺序。 */
export function flattenVisible(tree: HierarchyTree, expanded: ReadonlySet<string>): HierarchyNode[] {
  const out: HierarchyNode[] = []
  const walk = (nodes: HierarchyNode[]): void => {
    for (const n of nodes) {
      out.push(n)
      if (n.children.length > 0 && expanded.has(n.key)) walk(n.children)
    }
  }
  walk(tree.roots)
  return out
}
