// scripts/lemeng/gen-retail-day-pipeline.mjs 的机检（#3231 / #3235）。
//
// 钉四件：① 生成器产出与仓内三个 day 变体逐字节一致（管线 JSON 不手编，手编了就会被下一次生成冲掉）；
// ② 谁驱动哪一份：08:50 重采（windows.l1）→ 带「新 ⊇ 旧」哨兵的 recollect 变体；
//    00:01 封版（close.l1）与手工回填 → 不带的 plain 变体（那时没有旧天文件，也是人工兜底通道）；
// ③ 两道落盘前哨兵的接线——违例行 → ctl.die(has-rows) → 触发边 → sink，sink 不启动就什么都写不了；
// ④ 哨兵的尺子与 dbt 侧 `assert_fct_order_event_grain_unique` 是同一把（两边各改各的就会漂）。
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
const RECOLLECT = 'lemeng.retail_order_line.day.recollect.json'
const GRAIN = ['system_book', 'bizday', 'order_no', 'order_detail_num']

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

function generate(name: string, extra: readonly string[] = []): Pipeline {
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
const committed = (file: string) => JSON.parse(readFileSync(join(PIPES, file), 'utf8')) as Pipeline

describe.each([
  ['day（96 页，plain）', DAY, [] as string[]],
  ['day.hp（160 页，plain）', DAY_HP, ['--pages', '160']],
  ['day.recollect（96 页，带哨兵②）', RECOLLECT, ['--prior-check']],
])('gen-retail-day-pipeline · %s', (_title, file, extra) => {
  it('生成器产出与仓内文件逐字节一致（手编过就会被这里抓到）', () => {
    generate(file, extra)
    expect(readFileSync(join(tmp, file), 'utf8')).toBe(readFileSync(join(PIPES, file), 'utf8'))
  })
})

describe('gen-retail-day-pipeline · 谁驱动哪一份变体', () => {
  const forEachRef = (file: string) => {
    const fe = committed(file).nodes.find((n) => n.data?.componentId === 'ctl.foreach' && n.id === 'fe')
    return String(fe?.data?.properties?.pipelineRef ?? '')
  }

  it('★ 08:50 重采（windows.l1）→ 带「新 ⊇ 旧」哨兵的 recollect 变体', () => {
    expect(forEachRef('lemeng.retail.windows.l1.json')).toBe('${workspace}/pipelines/' + RECOLLECT)
  })

  it('00:01 封版（close.l1）→ plain：那时还没有旧天文件，读了就是 404', () => {
    expect(forEachRef('lemeng.retail.close.l1.json')).toBe('${workspace}/pipelines/' + DAY)
  })

  it('手工回填（含容量变体的父管线）→ plain：封版失败过的日子靠它补（recollect 在那种日子上会 404）', () => {
    expect(forEachRef('lemeng.retail.day.backfill.json')).toBe('${workspace}/pipelines/' + DAY)
    expect(forEachRef('lemeng.retail.day.backfill.hp.json')).toBe('${workspace}/pipelines/' + DAY_HP)
  })

  it('管线名 = 文件 stem（#531 门禁）', () => {
    expect(committed(RECOLLECT).name).toBe('lemeng.retail_order_line.day.recollect')
  })
})

describe('gen-retail-day-pipeline · 落盘前哨兵①：重复粒度键（#3231）', () => {
  const p = generate(DAY)

  it('违例行节点：按行级粒度四列分组、只留重复的', () => {
    const dup = node(p, 'dup')
    expect(dup.data?.componentId).toBe('code.sql')
    const sql = String(dup.data?.properties?.sql)
    for (const col of GRAIN) expect(sql).toContain(col)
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
    expect(cols).toEqual(GRAIN)
    const sql = String(node(p, 'dup').data?.properties?.sql)
    const selectCols = sql
      .slice(sql.indexOf('SELECT') + 6, sql.indexOf('FROM'))
      .split(',')
      .map((l) => l.trim().split(/\s+/)[0])
    expect(selectCols.slice(0, 4)).toEqual(cols)
  })
})

describe('gen-retail-day-pipeline · 落盘前哨兵②：新 ⊇ 旧（#3235，仅 recollect 变体）', () => {
  const p = generate(RECOLLECT, ['--prior-check'])

  it('★ 旧天文件节点：读的就是 sink 要覆盖的那个对象（同一把 key、同一份连接）', () => {
    const prev = node(p, 'prev')
    expect(prev.data?.componentId).toBe('src.minio')
    const pp = prev.data?.properties ?? {}
    const sp = node(p, 'sink').data?.properties ?? {}
    expect(pp.key).toBe(sp.key)
    expect(pp.key).toBe('lemeng/retail_order_line/_DAY_DATA/system_book=${ITER_ITEM_SYSTEM_BOOK}/bizday=${ITER_ITEM_BIZDAY}/all.parquet')
    expect(pp.connectionRef).toBe(sp.connectionRef)
    expect(pp.bucket).toBe(sp.bucket)
    expect(pp.glob).toBe(false)
    expect(pp.format).toBe('parquet')
  })

  it('旧键 / 新键两个投影：同四列、定型一致，只靠 origin 区分', () => {
    for (const [id, origin] of [['prevkeys', 'old'], ['newkeys', 'new']] as const) {
      const n = node(p, id)
      expect(n.data?.componentId).toBe('code.sql')
      const sql = String(n.data?.properties?.sql)
      expect(sql).toContain(`'${origin}' AS origin`)
      for (const col of GRAIN) expect(sql).toContain(`AS ${col}`)
    }
  })

  it('违例行节点：旧键里、新键里找不到的那些', () => {
    const sql = String(node(p, 'missing').data?.properties?.sql)
    expect(sql).toMatch(/WHERE o\.origin = 'old'/)
    expect(sql).toMatch(/n\.origin = 'new'/)
    for (const col of GRAIN) expect(sql).toContain(`n.${col} = o.${col}`)
    expect(sql).toMatch(/NOT EXISTS/)
  })

  it('哨兵节点：有违例行即死，报错点名个数、账套、日期、issue 与人工兜底通道', () => {
    const die = node(p, 'missdie')
    expect(die.data?.componentId).toBe('ctl.die')
    expect(die.data?.properties?.condition).toBe('has-rows')
    const msg = String(die.data?.properties?.message)
    expect(msg).toContain('{rows}')
    expect(msg).toContain('${ITER_ITEM_SYSTEM_BOOK}')
    expect(msg).toContain('#3235')
    expect(msg).toContain('lemeng.retail.day.backfill')
  })

  it('★ 接线：prev → prevkeys → kmerge，gate → newkeys → kmerge（两路各占一个 main_N），kmerge → missing → missdie', () => {
    const kinds = (src: string, dst: string) =>
      p.edges.filter((e) => e.source === src && e.target === dst).map((e) => `${e.targetHandle}:${e.data?.connectionType}`)
    expect(kinds('prev', 'prevkeys')).toEqual(['main:main'])
    expect(kinds('prevkeys', 'kmerge')).toEqual(['main_1:main'])
    expect(kinds('gate', 'newkeys')).toEqual(['main:main'])
    expect(kinds('newkeys', 'kmerge')).toEqual(['main_2:main'])
    expect(kinds('kmerge', 'missing')).toEqual(['main:main'])
    expect(kinds('missing', 'missdie')).toEqual(['main:main'])
    // 汇流点必须且只能是 ctl.merge 的 main_1 / main_2（全部挂 main 会被验证器判「只读一路」）
    expect(node(p, 'kmerge').data?.componentId).toBe('ctl.merge')
    expect(into(p, 'kmerge').length).toBe(2)
  })

  it('★ missdie → sink 是触发边；sink = 一路 main（gate）+ 两路 trigger（dupdie、missdie），没有旁门', () => {
    expect(p.edges.filter((e) => e.source === 'missdie' && e.target === 'sink').map((e) => e.data?.connectionType)).toEqual(['trigger'])
    expect(into(p, 'sink').map((e) => `${e.source}:${e.data?.connectionType}`).sort()).toEqual([
      'dupdie:trigger',
      'gate:main',
      'missdie:trigger',
    ])
  })

  it('★ 每个落盘动作都在两道哨兵之后', () => {
    const sinks = p.nodes.filter((n) => n.type === 'sink').map((n) => n.id).sort()
    expect(sinks).toEqual(['msink', 'mst', 'receipt', 'sink'])
    for (const s of sinks) {
      expect(reaches(p, 'dupdie', s)).toBe(true)
      expect(reaches(p, 'missdie', s)).toBe(true)
    }
  })

  it('哨兵①（重复粒度键）在 recollect 变体里原样保留', () => {
    expect(node(p, 'dup').data).toEqual(node(generate(DAY), 'dup').data)
    expect(node(p, 'dupdie').data).toEqual(node(generate(DAY), 'dupdie').data)
  })

  it('plain 变体（day / day.hp）里没有哨兵②的任何节点——00:01 封版时没有旧天文件', () => {
    for (const [file, extra] of [[DAY, [] as string[]], [DAY_HP, ['--pages', '160']]] as const) {
      const ids = generate(file, extra).nodes.map((n) => n.id)
      for (const id of ['prev', 'prevkeys', 'newkeys', 'kmerge', 'missing', 'missdie']) expect(ids).not.toContain(id)
    }
  })
})
