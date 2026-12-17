// scripts/lemeng/check-zero-row-days.test.ts — 逐日缺口判据的纯函数自测（#3299）。
//
// 为什么跑 python --self-test 而不是重写一份 TS：判据本体是 python，复制一份就会漂移；
// 这里只钉「脚本能跑、自测断言全过」，断言本身由脚本内 `--self-test` 承载。
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

describe('check-zero-row-days.py 逐日缺口（2026-12-17，#3299）', () => {
  it('★ dense_day_gaps：单日缺分区 / 0 行报；T-1 缺与稀疏基线不报', () => {
    const r = spawnSync('python3', ['scripts/lemeng/check-zero-row-days.py', '--self-test'], {
      encoding: 'utf8',
    })
    expect(r.error).toBeUndefined()
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('SELFTEST_OK check-zero-row-days day_gap')
  })
})
