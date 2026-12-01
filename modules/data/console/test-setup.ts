// modules/data/console/test-setup.ts —— console 组件测试的全局等待口径。
//
// 为什么需要（2026-12-01 一天三次假红，每次不同用例）：
//   `console/system-map/index.test.tsx` 里「点节点 → 抽屉 fetch('/trail') → 渲染」这条链路，
//   在 CI 4 个包并发跑、机器慢一档时，**默认 1s 等不到，加了 5s 的那处也一样等不到**。
//   而断言的内容是「最终渲染出什么」，不是「多久内渲染出来」——超时值不该由默认值决定。
//
// 为什么是 10s：不是拍脑袋，是「已经出现过 5s 不够」的直接外推；再长会掩盖真卡死
// （用例级 testTimeout 仍是 15s，卡死照样红）。
//
// ⚠️ 只放宽**等待**，不放宽任何论断；也不改 `testTimeout`。
import { configure } from '@testing-library/react'

configure({ asyncUtilTimeout: 10_000 })
