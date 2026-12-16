// scripts/lemeng/gen-retail-day-pipeline.mjs 的机检（#3231）。
//
// 钉三件：① 生成器产出与仓内两个 day 变体逐字节一致（管线 JSON 不手编，手编了就会被下一次生成冲掉）；
// ② 「落盘前哨兵：重复粒度键」的接线——违例行 → ctl.die(has-rows) → 触发边 → sink；
// ③ 哨兵的尺子与 dbt 侧 `assert_fct_order_event_grain_unique` 是同一把（两边各改各的就会漂）。
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const GEN = join(ROOT, 'scripts/lemeng/gen-retail-day-pipeline.mjs')
const PIPES = join(ROOT, 'deploy/duckle/console/pipelines')
const DAY = 'lemeng.retail_order_line.day.json'
const DAY_HP = 'lemeng.retail_order_line.day.hp.json'

interface Edge {
  id: string
  source: string
  target: string
  sourceHandle?: string
  targetHandle?: string
  data?: { connectionType?: string }
}
interface GenNode {
  id: string
  type?: string
  data?: { label?: string; componentId?: string; properties?: Record<string, unknown> }
}
interface Pipeline {
  name: string
  nodes: GenNode[]
  edges: Edge[]
  _note?: string[]
}

const tmp = mkdtempSync(join(tmpdir(), 'gen-retail-day-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

function generate(name: string, extra: string[] = []): Pipeline {
  // 文件名必须与仓内同名：管线名取自文件 stem（#531 门禁），hp 变体还会回写回填父管线的引用
  execFileSync(process.execPath, [GEN, '--out', join(tmp, name), ...extra], { cwd: ROOT })
  return JSON.parse(readFileSync(join(tmp, name), 'utf8')) as Pipeline
}
const node = (p: Pipeline, id: string) => {
  const n = p.nodes.find((x) => x.id === id)
  if (!n) throw new Error(`管线里没有节点 ${id}`)
  return n
}
const into = (p: Pipeline, id: string) => p.edges.filter((e) => e.target === id)
/** 沿任意边（含触发边）从 from 能不能走到 to */
const reaches = (p: Pipeline, from: string, to: string): boolean => {
  const seen = new Set<string>()
  const stack = [from]
  while (stack.length) {
    const cur = stack.pop() as string
    if (cur === to) return true
    if (seen.has(cur)) continue
    seen.add(cur)
    stack.push(...p.edges.filter((e) => e.source === cur).map((e) => e.target))
  }
  return false
}

describe.each([['day（96 页）', DAY, [] as string[]], ['day.hp（160 页）', DAY_HP, ['--pages', '160']]])(
  'gen-retail-day-pipeline · %s', (_title, file, extra) => {
    it('生成器产出与仓内文件逐字节一致（手编过就会被这里抓到）', () => {
      generate(file, extra)
      expect(readFileSync(join(tmp, file), 'utf8')).toBe(readFileSync(join(PIPES, file), 'utf8'))
    })
  },
)

describe('gen-retail-day-pipeline · 落盘前哨兵：重复粒度键（#3231）', () => {
  const p = generate(DAY)

  it('违例行节点：按行级粒度四列分组、只留重复的', () => {
    const dup = node(p, 'dup')
    expect(dup.data?.componentId).toBe('code.sql')
    const sql = String(dup.data?.properties?.sql)
    for (const col of ['system_book', 'bizday', 'order_no', 'order_detail_num']) expect(sql).toContain(col)
    expect(sql).toMatch(/GROUP BY 1, 2, 3, 4/)
    expect(sql).toMatch(/HAVING count\(\*\) > 1/)
  })

  it('哨兵节点：有违例行即死，报错点名个数、账套、日期与 issue', () => {
    const die = node(p, 'dupdie')
    expect(die.data?.componentId).toBe('ctl.die')
    expect(die.data?.properties?.condition).toBe('has-rows')
    const msg = String(die.data?.properties?.message)
    expect(msg).toContain('{rows}')
    expect(msg).toContain('${ITER_ITEM_SYSTEM_BOOK}')
    expect(msg).toContain('${ITER_ITEM_BIZDAY}')
    expect(msg).toContain('#3231')
  })

  it('★ 接线：gate → dup → dupdie，dupdie → sink 是触发边；sink 的数据仍来自 gate', () => {
    const kinds = (src: string, dst: string) =>
      p.edges.filter((e) => e.source === src && e.target === dst).map((e) => e.data?.connectionType)
    expect(kinds('gate', 'dup')).toEqual(['main'])
    expect(kinds('dup', 'dupdie')).toEqual(['main'])
    expect(kinds('dupdie', 'sink')).toEqual(['trigger'])
    expect(kinds('gate', 'sink')).toEqual(['main'])
    // sink 只有一路数据（gate）+ 一路排序（dupdie）：多一路 main 就是绕过哨兵的旁门
    expect(into(p, 'sink').map((e) => `${e.source}:${e.data?.connectionType}`).sort()).toEqual(['dupdie:trigger', 'gate:main'])
  })

  it('★ 每个落盘动作都在哨兵之后：天文件 / 收据 / 封版标记（两处）都从 dupdie 可达', () => {
    const sinks = p.nodes.filter((n) => n.type === 'sink').map((n) => n.id).sort()
    expect(sinks).toEqual(['msink', 'mst', 'receipt', 'sink'])
    for (const s of sinks) expect(reaches(p, 'dupdie', s)).toBe(true)
  })

  it('哨兵的尺子 = dbt 侧 assert_fct_order_event_grain_unique 的粒度列（同一把，不许各改各的）', () => {
    const dbtTest = readFileSync(join(ROOT, 'dbt/tests/lemeng/assert_fct_order_event_grain_unique.sql'), 'utf8')
    const cols = dbtTest
      .slice(dbtTest.indexOf('select') + 'select'.length, dbtTest.indexOf('from'))
      .split('\n')
      .map((l) => l.trim().replace(/,$/, ''))
      .filter((l) => /^[a-z_]+$/.test(l))
    expect(cols).toEqual(['system_book', 'bizday', 'order_no', 'order_detail_num'])
    const sql = String(node(p, 'dup').data?.properties?.sql)
    const selectCols = sql
      .slice(sql.indexOf('SELECT') + 6, sql.indexOf('FROM'))
      .split(',')
      .map((l) => l.trim().split(/\s+/)[0])
    expect(selectCols.slice(0, 4)).toEqual(cols)
  })
})
