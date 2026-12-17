// console-drift.test.ts — #2629「运行态 vs 声明真相」对账的护栏。
//
// 守三件事：① 归属规则（专属/共享/forms 跳过）不能漂；② 三种判据的方向不能混
// （缺失=ERR、多余=WARN、孤儿只计数）；③ 清单不可读必须响亮失败（静默跳过 = 又一次观测面黑了）。

import { describe, expect, it } from 'vitest'
import { booksFor, collect, countOrphanRuns, diffWorkspaces } from './console-drift.mjs'

describe('#2629 console 漂移对账', () => {
  it('归属规则：#531 账套后缀 = 专属；无后缀 = 共享族；forms.* = 与本两卷无关', () => {
    expect(booksFor('lemeng.request.order.l0.3120.json')).toEqual(['3120'])
    expect(booksFor('lemeng.request.order.l0.64188.json')).toEqual(['64188'])
    expect(booksFor('lemeng.retail.tick.l1.json')).toEqual(['3120', '64188'])
    expect(booksFor('forms.submission.l0.json')).toBeNull()
  })

  it('① 声明有、卷里没有 ⇒ ERR（部署没落地 / 有人手删）', () => {
    const out = diffWorkspaces(
      ['a.3120.json', 'shared.json'],
      { 3120: ['shared.json'] }, // 缺 a.3120.json
    )
    expect(out[0].ok).toBe(false)
    expect(out[0].detail).toContain('ERR')
    expect(out[0].detail).toContain('a.3120.json')
  })

  it('② 卷里多出 ⇒ WARN，且**不翻 ERR**（实验残留无害，但要可见）', () => {
    const out = diffWorkspaces(
      ['shared.json'],
      { 3120: ['shared.json', 'mvbf-3120-w0.json', 'tmp.fanout.exp.json'] },
    )
    expect(out[0].ok).toBe(true)
    expect(out[0].verdict).toBe('WARN')
    expect(out[0].detail).toContain('mvbf-3120-w0.json')
    expect(out[0].detail).toContain('extra=2')
  })

  it('归属规则必须两处同源：forms.* 不在仓清单里，也不该算「卷内多余」', () => {
    // 真机 2026-11-21：两卷里都留着 forms.submission.l0.json（forms 专属 console 建立前的分发残留）
    const out = diffWorkspaces(
      ['shared.json'],
      { 3120: ['shared.json', 'forms.submission.l0.json'] },
    )
    expect(out[0].verdict).toBeUndefined() // 不是 WARN——forms 与本卷无关
    expect(out[0].detail).toContain('extra=0')
  })

  it('③ 干净卷 ⇒ OK，且 detail 里带上孤儿 run 计数（可看趋势，不单独判红）', () => {
    const out = diffWorkspaces(['shared.json'], { 3120: ['shared.json'] }, { 3120: 7 })
    expect(out[0].ok).toBe(true)
    expect(out[0].verdict).toBeUndefined()
    expect(out[0].detail).toContain('orphanRuns=7')
  })

  it('账套隔离：3120 的专属件不该被要求出现在 64188 卷', () => {
    const out = diffWorkspaces(
      ['a.3120.json', 'b.64188.json'],
      { 3120: ['a.3120.json'], 64188: ['b.64188.json'] },
    )
    expect(out.every((v) => v.ok)).toBe(true)
  })

  it('清单不可读时 listJson 返回空数组（由 main 负责响亮失败，不在这里静默放过）', async () => {
    const mod = await import('./console-drift.mjs')
    expect(mod.listJson('/definitely/not/a/dir')).toEqual([])
  })

  it('孤儿 run 计数：runs/ 里有、pipelines/ 里没有', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const ws = mkdtempSync(join(tmpdir(), 'ws-'))
    mkdirSync(join(ws, 'pipelines'))
    mkdirSync(join(ws, 'runs'))
    writeFileSync(join(ws, 'pipelines', 'keep.json'), '{}')
    writeFileSync(join(ws, 'runs', 'keep.json'), '[]')
    writeFileSync(join(ws, 'runs', 'orphan-a.json'), '[]')
    writeFileSync(join(ws, 'runs', 'orphan-b.json'), '[]')
    expect(countOrphanRuns(ws)).toEqual({ orphan: 2, total: 3 })
  })
})

// ── #3236：内容漂移必须对每个卷都比 ─────────────────────────────────────────────────────
// 2026-12-16 真机：3120 卷有 3 件与仓内不一致（其中 retail.windows.l1 是 11-26 之前的版本），文件名集合却齐
// ⇒ 旧实现只对「名字集合已是 ERR」的卷比内容 ⇒ 一路 `OK 与仓内清单一致`。
describe('#3236 内容漂移：文件名齐、内容不同也必须判 ERR', () => {
  interface Fix {
    repo: string
    ws: Record<'3120' | '64188', string>
    putRepo: (name: string, body: string) => void
    putWs: (book: '3120' | '64188', name: string, body: string) => void
    putWsFile: (book: '3120' | '64188', rel: string, body: string) => void
  }
  function mk(): Fix {
    const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs') as typeof import('node:fs')
    const tmpdir = require('node:os').tmpdir() as string
    const { join } = require('node:path') as typeof import('node:path')
    // 仓结构：<consoleRoot>/pipelines/*.json + <consoleRoot>/{alerts,owners}.lemeng.json（#3267 起也比这两份）
    const consoleRoot = mkdtempSync(join(tmpdir, 'cd-console-'))
    const repo = join(consoleRoot, 'pipelines')
    mkdirSync(repo)
    const ALERTS = '{"rules":[{"match":"*","channel":"webhook"}]}'
    const OWNERS = '{"owners":[]}'
    writeFileSync(join(consoleRoot, 'alerts.lemeng.json'), ALERTS)
    writeFileSync(join(consoleRoot, 'owners.lemeng.json'), OWNERS)
    const ws = { 3120: mkdtempSync(join(tmpdir, 'cd-ws3120-')), 64188: mkdtempSync(join(tmpdir, 'cd-ws64188-')) }
    for (const d of Object.values(ws)) {
      mkdirSync(join(d, 'pipelines'))
      writeFileSync(join(d, 'alerts.json'), ALERTS)
      writeFileSync(join(d, 'owners.json'), OWNERS)
    }
    return {
      repo,
      ws,
      putRepo: (name, body) => writeFileSync(join(repo, name), body),
      putWs: (book, name, body) => writeFileSync(join(ws[book], 'pipelines', name), body),
      putWsFile: (book, rel, body) => writeFileSync(join(ws[book], rel), body),
    }
  }
  const declare = (f: Fix) => {
    f.putRepo('shared.json', '{"v":1}')
    f.putRepo('x.3120.json', '{"a":1}')
    // 64188 卷始终干净：它只该有共享族
    f.putWs('64188', 'shared.json', '{"v":1}')
  }

  it('★ 名字集合一致、但有一件内容与仓内不同 ⇒ ERR，detail 点名件数与文件', () => {
    const f = mk()
    declare(f)
    f.putWs('3120', 'shared.json', '{"v":0}') // 内容漂移
    f.putWs('3120', 'x.3120.json', '{"a":1}')
    const { verdicts } = collect({ repoDir: f.repo, workspaces: f.ws })
    expect(verdicts.map((v) => v.check)).toEqual(['console_drift:3120', 'console_drift:64188'])
    expect(verdicts[0].ok).toBe(false)
    expect(verdicts[0].verdict).toBe('ERR')
    expect(verdicts[0].detail).toContain('ERR 内容漂移 1 件（shared.json）')
    expect(verdicts[0].detail).toContain('extra=0') // 多余/孤儿计数不丢
    expect(verdicts[0].detail).not.toContain('OK 与仓内清单一致')
    expect(verdicts[1].detail).toContain('OK 与仓内清单一致') // 另一个卷不受牵连
  })

  it('内容逐字节一致 ⇒ 仍然 OK（不误报）', () => {
    const f = mk()
    declare(f)
    f.putWs('3120', 'shared.json', '{"v":1}')
    f.putWs('3120', 'x.3120.json', '{"a":1}')
    const { verdicts } = collect({ repoDir: f.repo, workspaces: f.ws })
    expect(verdicts.every((v) => v.ok)).toBe(true)
    expect(verdicts.every((v) => v.verdict === undefined)).toBe(true)
  })

  it('多余（WARN）+ 内容漂移 ⇒ ERR，两样都留在 detail 里；多余件不算内容漂移', () => {
    const f = mk()
    declare(f)
    f.putWs('3120', 'shared.json', '{"v":0}')
    f.putWs('3120', 'x.3120.json', '{"a":1}')
    f.putWs('3120', 'tmp.exp.json', '{}') // 仓里没有 = 多余，不是内容漂移
    const { verdicts } = collect({ repoDir: f.repo, workspaces: f.ws })
    expect(verdicts[0].verdict).toBe('ERR')
    expect(verdicts[0].detail).toContain('内容漂移 1 件（shared.json）')
    expect(verdicts[0].detail).not.toContain('tmp.exp.json）')
    expect(verdicts[0].detail).toContain('另：WARN 卷内多出 1 个')
    expect(verdicts[0].detail).toContain('extra=1')
  })

  it('缺件 + 内容漂移 ⇒ 一条 ERR 同时报两样', () => {
    const f = mk()
    declare(f)
    f.putWs('3120', 'shared.json', '{"v":0}') // 漂移；x.3120.json 缺
    const { verdicts } = collect({ repoDir: f.repo, workspaces: f.ws })
    expect(verdicts[0].ok).toBe(false)
    expect(verdicts[0].detail).toContain('卷内缺 1/')
    expect(verdicts[0].detail).toContain('；内容漂移 1 件（shared.json）')
  })

  it('★ #3267 配置漂移：卷内 alerts.json 与仓内不同 ⇒ ERR，另一个卷不受牵连', () => {
    const f = mk()
    declare(f)
    f.putWs('3120', 'shared.json', '{"v":1}')
    f.putWs('3120', 'x.3120.json', '{"a":1}')
    f.putWsFile('3120', 'alerts.json', '{"rules":[{"channel":{"channel":"webhook"}}]}')
    const { verdicts } = collect({ repoDir: f.repo, workspaces: f.ws })
    expect(verdicts[0].verdict).toBe('ERR')
    expect(verdicts[0].detail).toContain('配置漂移 1 件（alerts.json）')
    expect(verdicts[0].detail).toContain('#3267')
    expect(verdicts[1].ok).toBe(true)
    expect(verdicts[1].verdict).toBeUndefined()
  })

  it('★ #3267 配置漂移：owners.json 缺件也算；与管线内容漂移并存时一条 ERR 同时报两样', () => {
    const f = mk()
    declare(f)
    f.putWs('3120', 'shared.json', '{"v":0}') // 管线内容漂移
    f.putWs('3120', 'x.3120.json', '{"a":1}')
    require('node:fs').rmSync(require('node:path').join(f.ws['3120'], 'owners.json'))
    const { verdicts } = collect({ repoDir: f.repo, workspaces: f.ws })
    expect(verdicts[0].verdict).toBe('ERR')
    expect(verdicts[0].detail).toContain('内容漂移 1 件（shared.json）')
    expect(verdicts[0].detail).toContain('配置漂移 1 件（owners.json(卷内缺)）')
    expect(verdicts[1].ok).toBe(true)
  })
})
