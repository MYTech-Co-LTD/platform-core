// value-formats.ts — 报表数值格式的闭集（P4-1，设计 2026-12-16-goal-dashboard-ui-parity §3.1）。
//
// 单独成文件、零依赖：report-spec（zod）与 report-token-parse（token 语法）互相引用，枚举放哪一边都会成环。
// 度量列 / KPI / 对比卡 / 瀑布 / 迷你趋势 / v2 块 / L2 token 共用这一份；**格式化的实现只有一处**
// （report-format.ts 的 formatValue，路线图硬规则 2）。
//
// `currency_wan` / `wan`：绝对值 ≥1 万给 1 位小数加「万」，否则取整、不带千分位（对齐 data-analysis）。
export const VALUE_FORMATS = ['currency', 'number', 'percent', 'currency_wan', 'wan'] as const

export type ValueFormat = (typeof VALUE_FORMATS)[number]
