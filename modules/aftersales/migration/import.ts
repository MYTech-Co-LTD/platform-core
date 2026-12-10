// import.ts — 清洗行 → 目标库（幂等 upsert；source_id 是幂等位，重跑收敛）。
// 导入顺序约束（FK）：region → store → product → employee(含 employee_store) → rule →
// employee_approval → ticket。archive_* 在 T4 并入（同一顺序原则）。
// 跳行纪律：必填枚举（status/amountType/approveType）为 null = 源值不在词表——**跳行并记
// reasons（unknown_*）**，绝不落列缺省（列 default 'pending' 就是当年要消灭的硬映射——与
// clean.ts 的 mapValue 无 fallback 同一条裁决，T3「按 skip 计数对照」以此为实现面）。
// not-null 时间列的缺值不属「词表未知」：按 `?? new Date()` 收口到列缺省语义（created_at → 迁移时刻），
// 避免一行缺值 23502 打断整批。**例外（2026-09-22 裁决）：ticket_rule.refund_ratio 缺值不落 0**——
// 「没有比例的规则」静默落 0 = 替业务写死「无退款」：新行跳行记因（missing_refund_ratio）；
// 已存在行不因源缺值降级（比例列只在源有值时才被写，见 importRule 的等价守卫）。
import type { Pool } from 'pg'
import type {
  CleanEmployee, CleanEmployeeApproval, CleanProduct, CleanRegion, CleanRule, CleanStore, CleanTicket,
} from './clean'
import { writeAudit } from '../domain/audit'

export interface ImportStat {
  table: string
  fetched: number
  imported: number
  skipped: number
  reasons: Record<string, number>
}

function newStat(table: string, fetched: number): ImportStat {
  return { table, fetched, imported: 0, skipped: 0, reasons: {} }
}
function skip(stat: ImportStat, reason: string): void {
  stat.skipped += 1
  stat.reasons[reason] = (stat.reasons[reason] ?? 0) + 1
}

/** 档案 source_id → 库内 id 的映射（FK 解析用）。 */
async function sourceIdMap(pool: Pool, org: string, table: 'region' | 'store' | 'product'): Promise<Map<string, number>> {
  const r = await pool.query<{ source_id: string; id: string }>(
    `select source_id, id from aftersales.${table} where org = $1 and source_id <> ''`, [org])
  return new Map(r.rows.map((row) => [row.source_id, Number(row.id)]))
}

export async function importRegion(pool: Pool, org: string, rows: CleanRegion[]): Promise<ImportStat> {
  const stat = newStat('region', rows.length)
  for (const r of rows) {
    if (!r.sourceId) { skip(stat, 'no_source_id'); continue }
    await pool.query(
      `insert into aftersales.region (org, source_id, name) values ($1, $2, $3)
       on conflict (org, source_id) where source_id <> '' do update set name = excluded.name`,
      [org, r.sourceId, r.name],
    )
    stat.imported += 1
  }
  return stat
}

export async function importStore(pool: Pool, org: string, rows: CleanStore[]): Promise<ImportStat> {
  const stat = newStat('store', rows.length)
  const regions = await sourceIdMap(pool, org, 'region')
  for (const r of rows) {
    if (!r.sourceId) { skip(stat, 'no_source_id'); continue }
    const regionId = r.regionSourceId ? regions.get(r.regionSourceId) ?? null : null
    await pool.query(
      `insert into aftersales.store (org, source_id, name, region_id, address, phone)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (org, source_id) where source_id <> ''
       do update set name = excluded.name, region_id = excluded.region_id,
                     address = excluded.address, phone = excluded.phone`,
      [org, r.sourceId, r.name, regionId, r.address, r.phone],
    )
    stat.imported += 1
  }
  return stat
}

export async function importProduct(pool: Pool, org: string, rows: CleanProduct[]): Promise<ImportStat> {
  const stat = newStat('product', rows.length)
  for (const r of rows) {
    if (!r.sourceId) { skip(stat, 'no_source_id'); continue }
    await pool.query(
      `insert into aftersales.product (org, source_id, name, spec, basic_quantity, basic_unit_price_minor)
       values ($1, $2, $3, $4, $5, $6)
       on conflict (org, source_id) where source_id <> ''
       do update set name = excluded.name, spec = excluded.spec,
                     basic_quantity = excluded.basic_quantity,
                     basic_unit_price_minor = excluded.basic_unit_price_minor`,
      [org, r.sourceId, r.name, r.spec, r.basicQuantity, r.basicUnitPriceMinor ?? 0n],
    )
    stat.imported += 1
  }
  return stat
}

export interface ImportEmployeeOpts {
  /**
   * 无忌门店 id → `data.dim_branch.code`（2026-11-23 冷启动裁决，issue #2729）。
   * 提供时优先用映射：employee.store_code / employee_store.store_code 直接落 dim code，
   * 未命中的段计入 unresolved_store_ref（可见计数，不静默）。
   * 不提供时维持 #476 的旧行为（落 aftersales.store 本地 id）——仅供无映射的应急/测试。
   */
  storeCodeMap?: ReadonlyMap<string, string>
}

/** pg 的最小查询面（Pool 与 PoolClient 都满足）。 */
type Db = { query: (sql: string, params?: unknown[]) => Promise<any> }

/** 导入脚本在审计里的 actor：固定前缀标「脚本跑的」，与真人操作（userId / openid）区分（同 GC_JOB_ACTOR）。 */
export const IMPORT_ACTOR = 'script:migrate-aftersales-wuji'

/** 门店引用解析：有 storeCodeMap ⇒ 产出 dim_branch.code；无 ⇒ 旧行为（aftersales.store 本地 id）。
 *  未命中计入 unresolved（调用方记 reasons——丢的是「链」不是「行」，但必须可见）。 */
function resolveStoreCodes(
  r: CleanEmployee, opts: ImportEmployeeOpts, stores: Map<string, number> | null,
): { codes: string[]; unresolved: number } {
  const codes: string[] = []
  let unresolved = 0
  if (opts.storeCodeMap) {
    for (const sid of r.storeSourceIds) {
      const code = opts.storeCodeMap.get(sid)
      if (code === undefined) unresolved++
      else codes.push(code)
    }
  } else {
    const resolved = r.storeSourceIds.map((sid) => stores?.get(sid) ?? null)
    unresolved = resolved.filter((id) => id === null).length
    for (const id of resolved) if (id !== null) codes.push(String(id))
  }
  return { codes, unresolved }
}

/** 员工门店链的快照替换（先清后插——源是全量，重跑收敛；§2.5 规范化）。 */
async function replaceEmployeeStores(db: Db, org: string, employeeId: number, codes: string[]): Promise<void> {
  await db.query(`delete from aftersales.employee_store where org = $1 and employee_id = $2`, [org, employeeId])
  for (const code of codes) {
    await db.query(
      `insert into aftersales.employee_store (org, employee_id, store_code) values ($1, $2, $3)
       on conflict (org, employee_id, store_code) do nothing`,
      [org, employeeId, code],
    )
  }
}

async function readStoreCodes(db: Db, org: string, employeeId: number): Promise<string[]> {
  const res = await db.query(
    `select store_code from aftersales.employee_store where org = $1 and employee_id = $2 order by store_code`,
    [org, employeeId])
  return (res.rows as Array<{ store_code: string }>).map((x) => x.store_code)
}

/** 「可认领」的已登记行：同租户、同 openid、还没挂源 id（= 线上自己登记/审批出来的，不是迁移行）。 */
interface ClaimableEmployee { id: string; name: string; approve_status: string; store_code: string }

/** 取可认领行；没有 openid（找不到锚）或已被认领 ⇒ undefined。
 *  `order by id` 与审批通过的写回口径一致（registration-manage 同样取 id 最小的那行）。 */
async function findClaimable(pool: Db, org: string, openId: string): Promise<ClaimableEmployee | undefined> {
  if (!openId) return undefined
  const res = await pool.query(
    `select id, name, approve_status, store_code from aftersales.employee
      where org = $1 and open_id = $2 and source_id = ''
      order by id limit 1`,
    [org, openId],
  )
  return (res.rows as ClaimableEmployee[])[0]
}

/**
 * 认领（2026-12-10 无感迁移）：源行并到「同 openid 的已登记行」上，**不另插一行**。
 *
 * 为什么：`employee` 在 (org, open_id) 上**没有唯一约束**（001 只有普通索引），而移动端
 * 「我的登记」取 `rows[0]`——同 openid 两行 = 读到随机一行（门店可能错），提单资格跟着错。
 * 同一公众号下 openid 不变 ⇒ 线上已经自己登记过的人，迁进来必须落到原来那一行（id 不变，
 * 挂在旧 id 上的工单/绑定都不动）。
 *
 * 同事务：改档 + 快照替换门店链 + 审计。审计 detail 记前后门店集合与状态——合并是导入里唯一
 * 会**覆盖线上数据**的一步，前像留在这里才谈得上回退；按 audit 纪律不记手机号明文。
 */
async function claimEmployee(
  pool: Pool, org: string, existing: ClaimableEmployee,
  r: CleanEmployee, approveStatus: string, primaryStoreCode: string, codes: string[],
): Promise<number> {
  const employeeId = Number(existing.id)
  const client = await pool.connect()
  try {
    await client.query('begin')
    // 前像在事务内读（`existing` 是预检那一刻的快照，并发下可能已变——审计要对的是「实际被覆盖的值」）
    const beforeRow = (await client.query(
      `select name, approve_status, store_code from aftersales.employee where org = $1 and id = $2`,
      [org, employeeId])).rows[0] as { name: string; approve_status: string; store_code: string }
    const before = await readStoreCodes(client, org, employeeId)
    await client.query(
      `update aftersales.employee
          set source_id = $3, name = $4, phone = $5, approve_status = $6, store_code = $7
        where org = $1 and id = $2`,
      [org, employeeId, r.sourceId, r.name, r.phone, approveStatus, primaryStoreCode],
    )
    await replaceEmployeeStores(client, org, employeeId, codes)
    await writeAudit(client, {
      org, actor: IMPORT_ACTOR, action: 'employee.import.merge', target: String(employeeId),
      detail: {
        sourceId: r.sourceId,
        before: {
          name: beforeRow.name, approveStatus: beforeRow.approve_status,
          storeCode: beforeRow.store_code, storeCodes: before,
        },
        after: { name: r.name, approveStatus, storeCode: primaryStoreCode, storeCodes: [...new Set(codes)] },
      },
    })
    await client.query('commit')
    return employeeId
  } catch (e) {
    await client.query('rollback').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

/** 认领预检的一行（apply 前的只读视图；before/after 与审计 detail 同形）。 */
export interface EmployeeClaimPlan {
  employeeId: number
  sourceId: string
  before: { approveStatus: string; storeCodes: string[] }
  after: { approveStatus: string; storeCodes: string[] }
}

/**
 * 认领预检（**只读**）：这批源行里，哪些会认领线上已登记的员工，门店集合会怎么变。
 * dry-run 没有库就看不到「会合并谁」——而合并恰恰是导入里唯一覆盖线上数据的一步，
 * 必须在写库之前让人看见（CLI 在 dry-run 里打印；apply 前对「把门店清空」的认领拒绝执行）。
 * 只看导入不会被跳过的行（与 importEmployee 的跳行判据一致）。
 */
export async function planEmployeeClaims(
  pool: Db, org: string, rows: CleanEmployee[], opts: ImportEmployeeOpts = {},
): Promise<EmployeeClaimPlan[]> {
  const stores = opts.storeCodeMap ? null : await sourceIdMap(pool as Pool, org, 'store')
  const out: EmployeeClaimPlan[] = []
  for (const r of rows) {
    if (!r.sourceId || r.approveStatus === null) continue
    const existing = await findClaimable(pool, org, r.openId)
    if (!existing) continue
    const employeeId = Number(existing.id)
    const { codes } = resolveStoreCodes(r, opts, stores)
    out.push({
      employeeId,
      sourceId: r.sourceId,
      before: { approveStatus: existing.approve_status, storeCodes: await readStoreCodes(pool, org, employeeId) },
      after: { approveStatus: r.approveStatus, storeCodes: [...new Set(codes)] },
    })
  }
  return out
}

export async function importEmployee(
  pool: Pool,
  org: string,
  rows: CleanEmployee[],
  opts: ImportEmployeeOpts = {},
): Promise<ImportStat> {
  const stat = newStat('employee', rows.length)
  // 有映射时不需要再解析本地 store 行（那条路只在无映射的旧行为下使用）
  const stores = opts.storeCodeMap ? null : await sourceIdMap(pool, org, 'store')
  for (const r of rows) {
    if (!r.sourceId) { skip(stat, 'no_source_id'); continue }
    const approveStatus = r.approveStatus
    if (approveStatus === null) { skip(stat, 'unknown_status'); continue }
    // 源无审批态字段、按默认值补的：可见计数（不静默），不算跳过（行照常导入）
    if (r.approveStatusDefaulted) stat.reasons['defaulted_status'] = (stat.reasons['defaulted_status'] ?? 0) + 1
    // 没有 openid 的行照常导入，但移动端永远认不出这个人（身份锚就是 openid）——可见计数，不静默。
    if (!r.openId) stat.reasons['no_openid'] = (stat.reasons['no_openid'] ?? 0) + 1
    // 门店引用解析成两条路：
    //  · 有 storeCodeMap ⇒ 产出 dim_branch.code（正确编码），未命中计入计数
    //  · 无 ⇒ 旧行为：解析 aftersales.store 本地 id（⚠️ #476：与 dim code 不同源，仅应急）
    const { codes, unresolved } = resolveStoreCodes(r, opts, stores)
    // 不可解析段：计入 reasons（信息面，**不增 skipped**——行本身已导入，丢的是「链」不是「行」）。
    // 静默丢段 = 对账黑洞：链表没有源侧计数可对，唯一可见性就是这里的计数。
    if (unresolved > 0) stat.reasons['unresolved_store_ref'] = (stat.reasons['unresolved_store_ref'] ?? 0) + unresolved
    // 「没有匹配的就不迁」（2026-12-10 人裁）：门店一个都没解析出来的行**不导入**。
    // 落库成 0 门店 = 登记为已通过却哪家店都不能提单（归属是执法性的），比不入库更糟——
    // 不入库至少计数可见（no_resolved_store），维表补店后重跑即可补上（幂等）。
    if (codes.length === 0) { skip(stat, 'no_resolved_store'); continue }
    // 主门店 = 第一个解析成功的（§2.5：employee.store_code 保留「主门店」语义，可空）
    const primaryStoreCode = codes[0] ?? ''
    // 2026-12-10 无感迁移：先按 openid 认领线上已登记的行（见 claimEmployee 的头注）。
    const existing = await findClaimable(pool, org, r.openId)
    let employeeId: number
    if (existing) {
      employeeId = await claimEmployee(pool, org, existing, r, approveStatus, primaryStoreCode, codes)
      stat.reasons['merged_by_openid'] = (stat.reasons['merged_by_openid'] ?? 0) + 1
    } else {
      const ins = await pool.query<{ id: string }>(
        `insert into aftersales.employee (org, source_id, name, phone, open_id, approve_status, store_code)
         values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (org, source_id) where source_id <> ''
         do update set name = excluded.name, phone = excluded.phone, open_id = excluded.open_id,
                       approve_status = excluded.approve_status, store_code = excluded.store_code
         returning id`,
        [org, r.sourceId, r.name, r.phone, r.openId, approveStatus, primaryStoreCode],
      )
      employeeId = Number(ins.rows[0].id)
      await replaceEmployeeStores(pool, org, employeeId, codes)
    }
    stat.imported += 1
  }
  // 导入后不变量：同一 openid 在租户内只能有一行。没有唯一约束兜底（001 只有普通索引，
  // 加不了——源 openid 两种拼写可能撞），所以每次导入后数一遍并计入 reasons：非 0 = 有人
  // 的「我的登记」会随机读到一行，必须人工合并后才能算迁移完成。
  const dup = await pool.query<{ n: number }>(
    `select count(*)::int as n from (
       select open_id from aftersales.employee
        where org = $1 and open_id <> '' group by open_id having count(*) > 1) t`,
    [org])
  if (dup.rows[0]!.n > 0) stat.reasons['duplicate_openid'] = dup.rows[0]!.n
  return stat
}

export async function importEmployeeApproval(pool: Pool, org: string, rows: CleanEmployeeApproval[]): Promise<ImportStat> {
  const stat = newStat('employee_approval', rows.length)
  for (const r of rows) {
    if (!r.sourceId) { skip(stat, 'no_source_id'); continue }
    if (r.status === null) { skip(stat, 'unknown_status'); continue }
    if (r.approveType === null) { skip(stat, 'unknown_approve_type'); continue }
    await pool.query(
      `insert into aftersales.employee_approval
         (org, source_id, open_id, approve_type, status, old_info, new_info, created_at, decided_at, decided_by)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10)
       on conflict (org, source_id) where source_id <> ''
       do update set status = excluded.status, old_info = excluded.old_info, new_info = excluded.new_info,
                     decided_at = excluded.decided_at, decided_by = excluded.decided_by`,
      [org, r.sourceId, r.openId, r.approveType, r.status,
       JSON.stringify(r.oldInfo), JSON.stringify(r.newInfo),
       r.createdAt ?? new Date(), r.decidedAt, r.decidedBy || null],
    )
    stat.imported += 1
  }
  return stat
}

export async function importRule(pool: Pool, org: string, rows: CleanRule[]): Promise<ImportStat> {
  const stat = newStat('ticket_rule', rows.length)
  for (const r of rows) {
    if (!r.sourceId) { skip(stat, 'no_source_id'); continue }
    if (r.refundRatio === null) {
      // 裁决（2026-09-22）：缺比例的规则**不新增**——静默落 0 等于替业务写死「无退款」，跳行记因。
      // 重跑例外：库内已有该行（比例已录）不算缺行——其余字段照更新，比例列**不写**。
      // 「源有值才 set」的守卫没法住进单条 upsert：NOT NULL 在 conflict 仲裁**之前**先检，
      // 携 NULL 走 insert 腿必 23502（即便该行命中冲突、根本轮不到 DO UPDATE）——实测如此；
      // 故拆成这条**不碰比例列**的 update 作等价形态（比例只在下方源有值的 upsert 里被写）。
      const exists = await pool.query(
        `select 1 from aftersales.ticket_rule where org = $1 and source_id = $2`, [org, r.sourceId])
      if (exists.rows.length === 0) { skip(stat, 'missing_refund_ratio'); continue }
      await pool.query(
        `update aftersales.ticket_rule set name = $3, remark = $4 where org = $1 and source_id = $2`,
        [org, r.sourceId, r.name, r.remark])
      stat.imported += 1
      continue
    }
    await pool.query(
      `insert into aftersales.ticket_rule (org, source_id, name, refund_ratio, remark)
       values ($1, $2, $3, $4, $5)
       on conflict (org, source_id) where source_id <> ''
       do update set name = excluded.name, refund_ratio = excluded.refund_ratio, remark = excluded.remark`,
      [org, r.sourceId, r.name, r.refundRatio, r.remark],
    )
    stat.imported += 1
  }
  return stat
}

export async function importTicket(pool: Pool, org: string, rows: CleanTicket[]): Promise<ImportStat> {
  const stat = newStat('ticket', rows.length)
  const products = await sourceIdMap(pool, org, 'product')
  const productNames = new Map<string, string>(
    (await pool.query<{ source_id: string; name: string }>(
      `select source_id, name from aftersales.product where org = $1 and source_id <> ''`, [org],
    )).rows.map((row) => [row.source_id, row.name]),
  )
  const stores = await sourceIdMap(pool, org, 'store')
  const storeNames = new Map<string, string>(
    (await pool.query<{ source_id: string; name: string }>(
      `select source_id, name from aftersales.store where org = $1 and source_id <> ''`, [org],
    )).rows.map((row) => [row.source_id, row.name]),
  )
  for (const r of rows) {
    if (!r.sourceId) { skip(stat, 'no_source_id'); continue }
    if (r.status === null) { skip(stat, 'unknown_status'); continue }
    if (r.amountType === null) { skip(stat, 'unknown_amount_type'); continue }
    // 二义洗清（§3.3：product_name 存 ID 或名称）：值命中档案 source_id ⇒ 挂 FK + 以档案名为快照；
    // 否则视为名称快照、不挂 FK。store 同理。
    const productId = products.get(r.productRefRaw) ?? null
    const productName = productId !== null ? productNames.get(r.productRefRaw) ?? '' : r.productRefRaw
    const storeId = stores.get(r.storeRefRaw) ?? null
    const storeName = storeId !== null ? storeNames.get(r.storeRefRaw) ?? '' : r.storeRefRaw
    await pool.query(
      `insert into aftersales.ticket
         (org, source_id, code, submitter_openid, product_id, product_name, store_id, store_name,
          damage_quantity, basic_quantity, basic_unit_price_minor, status, amount_type, amount_minor,
          refund_ratio, operator, remark, related_order, created_at, processed_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       on conflict (org, source_id) where source_id <> ''
       do update set code = excluded.code, submitter_openid = excluded.submitter_openid,
                     product_id = excluded.product_id, product_name = excluded.product_name,
                     store_id = excluded.store_id, store_name = excluded.store_name,
                     damage_quantity = excluded.damage_quantity, basic_quantity = excluded.basic_quantity,
                     basic_unit_price_minor = excluded.basic_unit_price_minor, status = excluded.status,
                     amount_type = excluded.amount_type, amount_minor = excluded.amount_minor,
                     refund_ratio = excluded.refund_ratio, operator = excluded.operator,
                     remark = excluded.remark, related_order = excluded.related_order,
                     processed_at = excluded.processed_at`,
      [org, r.sourceId, r.code, r.submitterOpenid, productId, productName, storeId, storeName,
       r.damageQuantity, r.basicQuantity, r.basicUnitPriceMinor ?? 0n, r.status,
       r.amountType, r.amountMinor ?? 0n, r.refundRatio, r.operator, r.remark, r.relatedOrder,
       r.createdAt ?? new Date(), r.processedAt],
    )
    stat.imported += 1
  }
  return stat
}
