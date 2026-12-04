// scripts/askdata/self-update.test.ts — askdata 宿主脚本自更新的单测进 CI（#3118）。
//
// 为什么要有这层包装：`scripts/askdata/test_*.py` 是标准库 unittest，**此前没有任何 CI 接线**
// （ci.yml / test-all.mjs 里一处引用都没有）——写了也从不跑。本文件把 test_self_update 接进
// `vitest run --dir scripts`（test:guard），让自更新的判据（锁自校验 / 白名单 / 完整 SHA /
// 原子覆盖 / 失败投探针）真的在每轮 CI 上被执行。运行器没有 python3 时跳过并在名里可见。
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const here = fileURLToPath(new URL('.', import.meta.url))
const python = spawnSync('python3', ['--version'], { encoding: 'utf8' })

describe.skipIf(python.status !== 0)('askdata self-update（python unittest，经 CI 包装）', () => {
  it('test_self_update：锁自校验 / 白名单 / 完整 SHA / 原子覆盖 / 失败投探针', () => {
    const r = spawnSync('python3', ['-m', 'unittest', '-q', 'test_self_update'], {
      cwd: here,
      encoding: 'utf8',
      timeout: 60_000,
    })
    const out = `${r.stdout}\n${r.stderr}`
    expect(r.status, out.slice(-1200)).toBe(0)
    // 只认 unittest 自己的汇总行（`Ran N tests` + 独占一行的 `OK` / `FAILED (…)`）——
    // 被测代码的失败路径**本来就会**打印 `SELF_UPDATE_FAILED …`，用 `toContain('FAILED')`
    // 会把自己的正常输出误判成测试失败（2026-12-04 实测踩到）。
    expect(out).toMatch(/Ran \d+ tests? in [\d.]+s/)
    expect(out).toMatch(/\r?\nOK\r?\n/)
    expect(out).not.toMatch(/FAILED \(/)
  })
})
