#!/usr/bin/env node
// goal-period-freeze.mjs — 目标期「封版不可变」的收敛器（D9，spec 2026-12-05-goal-period-freeze-design.md）。
//
// 语义（**收敛**，不是一次动作）：以 `goals.goal_period.state` 为准，**逐表**判断——
//   · state='closed' 且**这张冻结表**还没有该期的行 ⇒ 从活 mart 复制一份快照（幂等：已有则跳过）；
//   · state='open' 且该表有该期的冻结行 ⇒ 删除（重开即自动解冻）；
//   · 冻结行**一旦写定就不再更新**——重复运行不会用新数据覆盖已封版的期。
// 为什么逐表（2026-12-05 真机）：原先把「已冻结的期」取各表并集——后登记的表（mart_goal_category 在
//   2026-11 已封版之后才进清单）就永远计划不到，生效视图里它那个关闭期一直读活表 = 不封版。
//   后登记的表下一次运行会对已关闭的期**补冻一次**（审计 detail 的 `_backfilled` 标出）；
//   补冻的是当时的活数，不是别的表定格那一刻的数。
// 为什么不做成 close 接口的一部分：close 跑在应用单元（只有平台库），而冻结要写数仓；
// 收敛器同时握有两个库，放在数据面 job 里最省耦合，且天然幂等（漏跑一次下次补上）。
//
// 覆盖的活 mart（看板读的每一张都要登记，测试钉住「清单 = 看板引用的 mart」）：
//   mart_goal_breakdown / mart_goal_category（按 period）/
//   mart_outbound_breakdown / mart_wholesale_external_daily（按 bizday 的月份）
//
// 用法（容器内，两库 env 齐全）：
//   pnpm exec tsx scripts/lemeng/goal-period-freeze.mjs            # dry-run：只打印计划
//   pnpm exec tsx scripts/lemeng/goal-period-freeze.mjs --apply    # 真写
import { createRequire } from 'node:module'

/**
 * 冻结清单：活表 → { 冻结表, 期键表达式（$1 为期 YYYY-MM）, 粒度键 }。新增喂看板的 mart 必须登记。
 * @typedef {{ live: string, frozen: string, periodExpr: string, keys: string[] }} FrozenTable
 * @type {readonly FrozenTable[]}
 */
export const FROZEN_TABLES = [
  {
    live: 'mart_goal_breakdown', frozen: 'goal_frozen_breakdown',
    periodExpr: 'period',
    keys: ['period', 'level', 'system_book', 'region_l1', 'region_name', 'branch_num'],
  },
  {
    live: 'mart_outbound_breakdown', frozen: 'goal_frozen_outbound_breakdown',
    periodExpr: "to_char(bizday, 'YYYY-MM')",
    keys: ['system_book', 'bizday', 'region_l1', 'region_name', 'branch_num'],
  },
  {
    live: 'mart_goal_category', frozen: 'goal_frozen_goal_category',
    periodExpr: 'period',
    keys: ['period', 'category'],
  },
  {
    live: 'mart_wholesale_external_daily', frozen: 'goal_frozen_wholesale_daily',
    periodExpr: "to_char(bizday, 'YYYY-MM')",
    keys: ['system_book', 'bizday'],
  },
]

/** @type {any} */
const { Pool } = createRequire(import.meta.url)('pg')

/**
 * 需要冻结的期 / 需要解冻的期（纯函数，单测直接喂）。
 * @param {Array<{period: string, state: 'open'|'closed'}>} periods
 * @param {ReadonlySet<string>} frozenPeriods 已有冻结行的期
 */
export function reconcilePlan(periods, frozenPeriods) {
  const freeze = []
  const unfreeze = []
  for (const p of periods) {
    if (p.state === 'closed' && !frozenPeriods.has(p.period)) freeze.push(p.period)
    if (p.state === 'open' && frozenPeriods.has(p.period)) unfreeze.push(p.period)
  }
  return { freeze: [...new Set(freeze)].sort(), unfreeze: [...new Set(unfreeze)].sort() }
}

/**
 * 逐表规划（纯函数，单测直接喂）：每张冻结表各自判断「要不要冻结 / 解冻哪些期」。
 * `backfill` = 这张表要冻结、但**别的冻结表早已有行**的期——只出现在「后登记的表」身上。
 * @param {Array<{period: string, state: 'open'|'closed'}>} periods
 * @param {Readonly<Record<string, ReadonlySet<string>>>} frozenByTable 冻结表名 → 已有冻结行的期
 * @returns {Record<string, { freeze: string[], unfreeze: string[], backfill: string[] }>}
 */
export function reconcilePlanByTable(periods, frozenByTable) {
  /** @type {Record<string, { freeze: string[], unfreeze: string[], backfill: string[] }>} */
  const out = {}
  const frozenElsewhere = new Set(
    FROZEN_TABLES.flatMap((t) => [...(frozenByTable[t.frozen] ?? [])]),
  )
  for (const t of FROZEN_TABLES) {
    const own = frozenByTable[t.frozen] ?? new Set()
    const plan = reconcilePlan(periods, own)
    out[t.frozen] = {
      ...plan,
      backfill: plan.freeze.filter((p) => frozenElsewhere.has(p)),
    }
  }
  return out
}

/**
 * 冻结表建表语句（列集与活表**完全一致**，`select *` 的联合才不会错列；台账在 goals 库）。
 * @param {FrozenTable} t
 */
function createSql(t) {
  return `create table if not exists ${t.frozen} as select * from ${t.live} where false`
}

/**
 * @param {any} pool
 * @param {string} table
 * @returns {Promise<string[]>}
 */
async function columnsOf(pool, table) {
  const { rows } = await pool.query(
    `select column_name from information_schema.columns where table_schema = current_schema() and table_name = $1 order by ordinal_position`,
    [table],
  )
  return rows.map((/** @type {{ column_name: string }} */ r) => r.column_name)
}

async function main() {
  const apply = process.argv.includes('--apply')
  const appUrl = process.env.DATABASE_URL
  const whUrl = process.env.DATA_WAREHOUSE_URL
  if (!appUrl || !whUrl) { console.error('goal-period-freeze: 缺 DATABASE_URL / DATA_WAREHOUSE_URL'); return 2 }
  const app = new Pool({ connectionString: appUrl, max: 1 })
  const wh = new Pool({ connectionString: whUrl, max: 1 })
  let rc = 0
  try {
    const { rows: periodRows } = /** @type {any} */ (await app.query(`select org, period, state from goals.goal_period order by org, period`))
    // 逐 org 处理（冻结表不带 org 列时按单租户；多租户部署下冻结表需按 org 分区——见 spec §4）
    /** @type {Array<{ org: string, period: string, state: 'open'|'closed' }>} */
    const pr = periodRows
    const orgs = [...new Set(pr.map((/** @type {any} */ r) => r.org))]
    for (const org of orgs) {
      const periods = pr.filter((/** @type {any} */ r) => r.org === org).map((/** @type {any} */ r) => ({ period: r.period, state: r.state }))
      /** @type {Record<string, Set<string>>} 冻结表名 → 已有冻结行的期 */
      const frozenByTable = {}
      for (const t of FROZEN_TABLES) {
        const exists = await wh.query(`select to_regclass($1) as t`, [t.frozen])
        if (exists.rows[0]?.t === null) {
          if (!apply) { console.log(JSON.stringify({ org, table: t.frozen, action: 'create(dry-run)' })); frozenByTable[t.frozen] = new Set(); continue }
          await wh.query(createSql(t))
        }
        // 冻结表与活表列集必须一致（活表加列后冻结表缺列 ⇒ 关闭事务会静默少列）
        if (apply) {
          const [liveCols, frozenCols] = await Promise.all([columnsOf(wh, t.live), columnsOf(wh, t.frozen)])
          const missing = liveCols.filter((c) => !frozenCols.includes(c))
          if (missing.length > 0) throw new Error(`${t.frozen} 列集落后于 ${t.live}：缺 ${missing.join(',')}（先 ALTER 再冻结）`)
        }
        const { rows } = await wh.query(`select distinct ${t.periodExpr} as period from ${t.frozen}`)
        frozenByTable[t.frozen] = new Set(rows.map((/** @type {any} */ r) => String(r.period)))
      }
      const plan = reconcilePlanByTable(periods, frozenByTable)
      const periodsOf = (/** @type {'freeze'|'unfreeze'} */ k) =>
        [...new Set(FROZEN_TABLES.flatMap((t) => plan[t.frozen][k]))].sort()
      if (!apply) {
        console.log(JSON.stringify({
          org, mode: 'dry-run',
          // 顶层两个数组保持旧形状（各表期的并集）；tables 是逐表明细
          freeze: periodsOf('freeze'), unfreeze: periodsOf('unfreeze'), tables: plan,
        }))
        continue
      }
      for (const t of FROZEN_TABLES) {
        for (const period of plan[t.frozen].unfreeze) {
          await wh.query(`delete from ${t.frozen} where ${t.periodExpr} = $1`, [period])
          console.log(JSON.stringify({ org, period, table: t.frozen, action: 'unfrozen' }))
        }
      }
      for (const period of periodsOf('freeze')) {
        /** @type {Record<string, number>} */
        const counts = {}
        /** @type {string[]} 后登记的表在这里补冻 */
        const backfilled = []
        for (const t of FROZEN_TABLES) {
          // 已有冻结行的表不动：冻结行一旦写定就不再更新
          if (!plan[t.frozen].freeze.includes(period)) continue
          const ins = await wh.query(
            `insert into ${t.frozen} select * from ${t.live} where ${t.periodExpr} = $1`,
            [period],
          )
          counts[t.frozen] = ins.rowCount
          if (plan[t.frozen].backfill.includes(period)) backfilled.push(t.frozen)
        }
        // 该期在某些表里本来就没有行（如当期没有外部批发）⇒ 逐表判据每轮都会再计划一次；
        // 全是 0 行时不写台账（否则每小时一条空审计）。
        if (Object.values(counts).reduce((a, b) => a + b, 0) === 0) {
          console.log(JSON.stringify({ org, period, action: 'freeze-noop', counts }))
          continue
        }
        const detail = backfilled.length > 0 ? { ...counts, _backfilled: backfilled } : counts
        await app.query(
          `insert into goals.period_freeze_audit(org, period, frozen_by, detail)
           values ($1, $2, 'goal-period-freeze', $3::jsonb)`,
          [org, period, JSON.stringify(detail)],
        ).catch((/** @type {Error} */ e) => {
          // 审计表缺席 ⇒ 响亮失败（冻结已经发生，但没有台账不可接受）
          throw new Error(`冻结审计写入失败（${period}）：${e.message}`)
        })
        console.log(JSON.stringify({ org, period, action: 'frozen', counts, ...(backfilled.length > 0 ? { backfilled } : {}) }))
      }
    }
  } catch (e) {
    console.error(`goal-period-freeze: ${e instanceof Error ? e.message : String(e)}`)
    rc = 2
  } finally {
    await app.end().catch(() => {})
    await wh.end().catch(() => {})
  }
  console.log(`GOAL_PERIOD_FREEZE_DONE mode=${apply ? 'apply' : 'dry-run'} rc=${rc}`)
  return rc
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.exit(await main())
}
