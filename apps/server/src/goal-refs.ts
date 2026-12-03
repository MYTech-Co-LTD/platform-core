// goal-refs.ts — 目标件跨模块引用端口的宿主组合（D13/F0）。
//
// 宿主不读 forms/data schema（B1）：两个模块各自用 createPorts 供给只读事实，
// 宿主只把两个端口适配成 goals 的 GoalReferencePort。缺任一供给 ⇒ undefined
// （goals 发布返回 GOAL_REFS_UNAVAILABLE，不静默放行）。
import type { GoalReferencePort, ModulePorts } from '@platform/sdk'

export function composeGoalReferencePort({
  forms,
  data,
}: {
  forms?: ModulePorts
  data?: ModulePorts
}): GoalReferencePort | undefined {
  const formContract = forms?.getFormContract
  const metric = data?.getMetricRef
  if (formContract === undefined || metric === undefined) return undefined
  return {
    formContract: (org, assetId) => formContract({ org, assetId }),
    metric: (org, metricId) => metric({ org, metricId }),
  }
}
