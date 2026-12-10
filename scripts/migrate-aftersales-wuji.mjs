// @ts-nocheck —— CLI 薄壳：纯核（wuji-source/clean/import/reconcile）在 modules/aftersales/migration/
// 有 vitest 兜底；scripts/ 不在 B1/B8/B9 扫描根内（apps/packages/modules 才是），故 env 键靠
// .env.example 的文档化条目自觉维护。
// migrate-aftersales-wuji.mjs — 售后 M2b：wuji 托管库 → aftersales.*（spec §3.3；issue #151）
// 用法：npx tsx scripts/migrate-aftersales-wuji.mjs --org <casdoor_org> [--tables t1,t2] [--store-map <csv>] [--employee-status-default approved|pending] [--apply]
//         [--sample N] [--sample-out DIR] [--groupbuy-unit fen|yuan]
// 默认 dry-run：拉取 + 清洗 + 打印报告，不写库（--apply 才写）。
// 员工认领预检（2026-12-10）：同一公众号下 openid 不变，线上已自己登记过的员工会被源行**认领**
// （落到原行，不另插一行）。dry-run 带上只读 DATABASE_URL 即可看到「谁被认领、门店怎么变」；
// 认领后门店会被清空的行，--apply 直接拒绝执行。
// env：WUJI_APPID / WUJI_DATA_ORIGIN（默认 https://data.wujisite.com）/ WUJI_KEY_<大写表名>；
//      DATABASE_URL（--apply 必填；dry-run 给了则多做一步**只读**的认领预检）。键值只在 env，绝不进仓/日志/提交。
// 必须用 tsx：纯核是 .ts；pg 经 createRequire 锚到 apps/server 解析（scripts/ 不属于 workspace
// 包——与 migrate-tenant-module-to-subs.mjs 同一坑，D6 切换时实测踩过）。
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { wujiCount, wujiFetchAll, maxMtimeOf } from '../modules/aftersales/migration/wuji-source.ts'
import * as clean from '../modules/aftersales/migration/clean.ts'
import * as imp from '../modules/aftersales/migration/import.ts'
import { parseStoreMap } from '../modules/aftersales/migration/store-map.ts'
import { expectedTicketSums, reconcileCounts, reconcileTicketSums } from '../modules/aftersales/migration/reconcile.ts'

const ALL_TABLES = [
  'region_info', 'store_info', 'product_archive', 'employee_info', 'employee_info_approve',
  'after_sales_rule', 'after_sales_work_order', 'group_buying_order', 'group_buying_order_item',
]

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? undefined : process.argv[i + 1]
}
const ORG = arg('org')
const APPLY = process.argv.includes('--apply')
const TABLES = (arg('tables') ?? ALL_TABLES.join(',')).split(',').map((s) => s.trim()).filter(Boolean)
const SAMPLE = arg('sample') ? Number(arg('sample')) : undefined
const SAMPLE_OUT = arg('sample-out')
const GROUPBUY_UNIT = arg('groupbuy-unit')
// 门店映射（2026-11-23，issue #2729）：无忌门店 id → dim_branch.code。
// 文件不进仓（含客户门店编码清单），随部署环境投递；只在日志打印条数，不打印内容。
const STORE_MAP = arg('store-map')
// 源表无审批态字段时的默认（2026-11-23 实测：山海 employee_info 是正式花名册，无 status 字段）。
// 缺省 approved；计数走 defaulted_status（可见，不静默）。只影响「字段缺席」，源有字段但值未知仍跳行。
const EMPLOYEE_STATUS_DEFAULT = arg('employee-status-default') ?? 'approved'

async function main() {
  if (!ORG) throw new Error('需要 --org <casdoor_org>（迁移目标租户）')
  const appid = process.env.WUJI_APPID
  const origin = process.env.WUJI_DATA_ORIGIN ?? 'https://data.wujisite.com'
  // 接口路径：山海租户给的是 /api/public/object（2026-11-23 实测可用）；缺省沿用私有两键口径
  const apiPath = process.env.WUJI_API_PATH ?? '/api/private/object'
  if (!appid) throw new Error('需要 WUJI_APPID（取法见 .env.example；本地临跑用 export，不落盘）')

  if (SAMPLE_OUT) await mkdir(SAMPLE_OUT, { recursive: true })
  const raw = {}
  for (const t of TABLES) {
    const schemakey = process.env[`WUJI_KEY_${t.toUpperCase()}`]
    if (!schemakey) throw new Error(`缺 WUJI_KEY_${t.toUpperCase()}（wuji 后台「数据源管理」逐表可见）`)
    const cfg = { origin, appid, schemaid: t, schemakey, apiPath }
    const count = await wujiCount(fetch, cfg)
    const rows = await wujiFetchAll(fetch, cfg, SAMPLE ? { maxRows: SAMPLE } : {})
    raw[t] = rows
    console.log(`[wuji] ${t}: count=${count} pulled=${rows.length} maxMtime=${maxMtimeOf(rows) ?? '-'}`)
    if (SAMPLE_OUT) {
      await writeFile(`${SAMPLE_OUT.replace(/\/$/, '')}/${t}.json`, JSON.stringify(rows, null, 2))
      console.log(`[sample] ${t} → ${SAMPLE_OUT}/${t}.json`)
    }
  }

  // 清洗（groupbuy 守门：接龙表在导入面出现但单位未证 ⇒ --apply 直接拒）
  if (APPLY) {
    if (TABLES.some((t) => t.startsWith('group_buying_'))) {
      if (GROUPBUY_UNIT !== 'fen' && GROUPBUY_UNIT !== 'yuan') {
        throw new Error('接龙表在导入面但 --groupbuy-unit 未给（fen|yuan）。单位只能来自 T3 拉样自证结论（SAMPLE-NOTES.md）或客户答复——禁猜。')
      }
      clean.setGroupbuyUnit(GROUPBUY_UNIT)
    }
    if (!process.env.DATABASE_URL) throw new Error('--apply 需要 DATABASE_URL')
  }

  const cleaned = {
    region: (raw.region_info ?? []).map(clean.cleanRegion),
    store: (raw.store_info ?? []).map(clean.cleanStore),
    product: (raw.product_archive ?? []).map(clean.cleanProduct),
    employee: (raw.employee_info ?? []).map((r) => clean.cleanEmployee(r, { defaultApproveStatus: EMPLOYEE_STATUS_DEFAULT })),
    approval: (raw.employee_info_approve ?? []).map(clean.cleanEmployeeApproval),
    rule: (raw.after_sales_rule ?? []).map(clean.cleanRule),
    ticket: (raw.after_sales_work_order ?? []).map(clean.cleanTicket),
  }

  // 门店映射（--store-map）：dry-run 也载入并校验——映射错了要在写库之前就看见。
  /** @type {Map<string, string> | undefined} */
  let storeCodeMap
  if (STORE_MAP) {
    const parsed = parseStoreMap(await readFile(STORE_MAP, 'utf8'))
    if (parsed.errors.length > 0) {
      throw new Error(`--store-map 有 ${parsed.errors.length} 行非法，拒绝执行：\n  ${parsed.errors.join('\n  ')}`)
    }
    storeCodeMap = parsed.map
    console.log(`[store-map] 载入 ${storeCodeMap.size} 条映射` + (parsed.duplicates > 0 ? `（重复 ${parsed.duplicates} 条，后者覆盖）` : ''))
    if (cleaned.employee.length > 0) {
      let hit = 0
      let miss = 0
      for (const e of cleaned.employee) {
        for (const sid of e.storeSourceIds) (storeCodeMap.has(sid) ? hit++ : miss++)
      }
      console.log(`[store-map] 覆盖率：命中 ${hit} / 未命中 ${miss}（未命中的段计入 unresolved_store_ref）`)
    }
  } else if (TABLES.includes('employee_info')) {
    console.log('[store-map] 未提供 --store-map：员工门店落 aftersales.store 本地 id（与 dim_branch.code 不同源，仅应急）')
  }

  // 库连接：--apply 必有（上面已校验）；dry-run 给了 DATABASE_URL 也连——**只读**的认领预检要用。
  let pool
  if (process.env.DATABASE_URL) {
    const requireFromServer = createRequire(new URL('../apps/server/package.json', import.meta.url))
    const { Pool } = requireFromServer('pg')
    pool = new Pool({ connectionString: process.env.DATABASE_URL })
  }
  try {
    // 认领预检（2026-12-10 无感迁移；纯核 = planEmployeeClaims，只读不写）：
    // 同一公众号下 openid 不变 ⇒ 线上已自己登记过的员工，源行会**认领**原行（不另插一行）。
    // 认领是导入里唯一覆盖线上数据的一步，必须在写库之前看见：谁被认领、门店集合怎么变。
    if (pool && TABLES.includes('employee_info')) {
      const claims = await imp.planEmployeeClaims(pool, ORG, cleaned.employee, { storeCodeMap })
      // 「把线上门店清空」的认领：源侧门店一个都没进映射——认领后这个人从「能提单」变成「没有门店」。
      const wipes = claims.filter((c) => c.before.storeCodes.length > 0 && c.after.storeCodes.length === 0)
      console.log(`[plan] 线上已登记、将被源行认领的员工 ${claims.length} 人` +
        (claims.length > 0 ? '（员工 id <- 源 id：门店 前 -> 后 / 审批态 前 -> 后）' : ''))
      for (const c of claims) {
        console.log(`  ${wipes.includes(c) ? '[!!] ' : ''}employee ${c.employeeId} <- ${c.sourceId}` +
          `  [${c.before.storeCodes.join(',')}] -> [${c.after.storeCodes.join(',')}]` +
          `  ${c.before.approveStatus} -> ${c.after.approveStatus}`)
      }
      if (wipes.length > 0) {
        console.log(`[plan] [!!] ${wipes.length} 人认领后将没有任何门店（源侧门店全部未进 --store-map）：` +
          `${wipes.map((c) => c.employeeId).join(', ')}`)
      }
      if (APPLY && wipes.length > 0) {
        throw new Error(`拒绝执行：${wipes.length} 名线上已登记员工在认领后会失去全部门店。` +
          '先把他们的无忌门店补进 --store-map（或确认该员工已不在岗）再重跑。')
      }
    } else if (TABLES.includes('employee_info')) {
      console.log('[plan] 未设 DATABASE_URL：跳过认领预检——看不到会合并哪些线上已登记员工；dry-run 建议也带上只读 DATABASE_URL')
    }

    if (!APPLY) {
      console.log(`[dry-run] 清洗完成（不写库）：${Object.entries(cleaned).map(([k, v]) => `${k}=${v.length}`).join(' ')}`)
      console.log('[dry-run] 工单金额和（对账期望，单位分）：', expectedTicketSums(cleaned.ticket))
      return
    }

    // 导入顺序 = FK 依赖序（T4 的 archive_* 接在 ticket 之后）
    const stats = []
    if (TABLES.includes('region_info')) stats.push(await imp.importRegion(pool, ORG, cleaned.region))
    if (TABLES.includes('store_info')) stats.push(await imp.importStore(pool, ORG, cleaned.store))
    if (TABLES.includes('product_archive')) stats.push(await imp.importProduct(pool, ORG, cleaned.product))
    if (TABLES.includes('employee_info')) {
      stats.push(await imp.importEmployee(pool, ORG, cleaned.employee, { storeCodeMap }))
    }
    if (TABLES.includes('after_sales_rule')) stats.push(await imp.importRule(pool, ORG, cleaned.rule))
    if (TABLES.includes('employee_info_approve')) stats.push(await imp.importEmployeeApproval(pool, ORG, cleaned.approval))
    if (TABLES.includes('after_sales_work_order')) stats.push(await imp.importTicket(pool, ORG, cleaned.ticket))
    for (const s of stats) {
      console.log(`[import] ${s.table}: fetched=${s.fetched} imported=${s.imported} skipped=${s.skipped} reasons=${JSON.stringify(s.reasons)}`)
    }
    // 认领 / openid 重复：不埋在 reasons 的 JSON 里，单独点出来（一个是可回退的凭据，一个是必须人工处理的红）
    const sum = (key) => stats.reduce((n, s) => n + (s.reasons[key] ?? 0), 0)
    if (sum('merged_by_openid') > 0) {
      console.log(`[import] 认领 ${sum('merged_by_openid')} 名线上已登记员工；前像/后像在 aftersales.audit` +
        `（action = employee.import.merge），据此可回退`)
    }
    if (sum('duplicate_openid') > 0) {
      console.log(`[import] DUPLICATE_OPENID=${sum('duplicate_openid')}：同一 openid 有多行，移动端「我的登记」会随机读一行` +
        '——人工合并后迁移才算完成')
    }
    const counts = await reconcileCounts(pool, ORG, [
      ...(TABLES.includes('region_info') ? [{ table: 'region', source: cleaned.region.length }] : []),
      ...(TABLES.includes('store_info') ? [{ table: 'store', source: cleaned.store.length }] : []),
      ...(TABLES.includes('product_archive') ? [{ table: 'product', source: cleaned.product.length }] : []),
      ...(TABLES.includes('employee_info') ? [{ table: 'employee', source: cleaned.employee.length }] : []),
      ...(TABLES.includes('after_sales_rule') ? [{ table: 'ticket_rule', source: cleaned.rule.length }] : []),
      ...(TABLES.includes('employee_info_approve') ? [{ table: 'employee_approval', source: cleaned.approval.length }] : []),
      ...(TABLES.includes('after_sales_work_order') ? [{ table: 'ticket', source: cleaned.ticket.length }] : []),
    ])
    for (const c of counts) console.log(`[reconcile] ${c.table}: source=${c.source} target=${c.target} ${c.ok ? 'OK' : '❌ DIFF'}`)
    if (TABLES.includes('after_sales_work_order')) {
      for (const s of await reconcileTicketSums(pool, ORG, expectedTicketSums(cleaned.ticket))) {
        console.log(`[reconcile] ${s.label}: expected=${s.expected} actual=${s.actual} ${s.ok ? 'OK' : '❌ DIFF'}`)
      }
    }
  } finally {
    if (pool) await pool.end()
  }
}

if (process.argv[1]?.endsWith('migrate-aftersales-wuji.mjs')) main().catch((e) => { console.error(e); process.exit(1) })
