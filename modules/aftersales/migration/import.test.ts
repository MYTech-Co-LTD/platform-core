import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { applyMigrations } from '../test-util'
import {
  IMPORT_ACTOR, importEmployee, importEmployeeApproval, importProduct, importRegion, importRule, importStore,
  importTicket, planEmployeeClaims,
} from './import'
import {
  FIXTURE_EMPLOYEE, FIXTURE_EMPLOYEE_APPROVE, FIXTURE_RULE, FIXTURE_TICKET,
} from './fixtures'
import { cleanEmployee, cleanEmployeeApproval, cleanRule, cleanStore, cleanTicket } from './clean'

const dbUrl = process.env.DATABASE_URL
const describePg = dbUrl ? describe : describe.skip
const ORG = 'test-m2b-import'

describePg('导入层（需要 DATABASE_URL）', () => {
  const pool = new Pool({ connectionString: dbUrl })

  beforeEach(async () => {
    await applyMigrations(pool)
    // 清序：先子后父（FK）
    await pool.query(`delete from aftersales.ticket_attachment where org = $1`, [ORG])
    await pool.query(`delete from aftersales.ticket where org = $1`, [ORG])
    await pool.query(`delete from aftersales.employee_store where org = $1`, [ORG])
    await pool.query(`delete from aftersales.employee where org = $1`, [ORG])
    await pool.query(`delete from aftersales.employee_approval where org = $1`, [ORG])
    await pool.query(`delete from aftersales.ticket_rule where org = $1`, [ORG])
    await pool.query(`delete from aftersales.product where org = $1`, [ORG])
    await pool.query(`delete from aftersales.store where org = $1`, [ORG])
    await pool.query(`delete from aftersales.region where org = $1`, [ORG])
    // 认领会写审计（employee.import.merge）——按本文件的 ORG 清，不做全局删除（同包并行文件共用测试库）
    await pool.query(`delete from aftersales.audit where org = $1`, [ORG])
  })
  afterAll(async () => {
    await pool.query(`delete from aftersales.audit where org = $1`, [ORG])
    expect(pool.ended, '池在本 afterAll 之前已被 end').toBe(false)
    await pool.end().catch(() => {})
  })

  it('链路：region→store（FK 解析）→product→employee（store_info 拆行+主门店）→ticket（二义洗清+快照）', async () => {
    await importRegion(pool, ORG, [
      { sourceId: 'R001', name: '华东' },
      { sourceId: 'R002', name: '华北' },
    ])
    // 夹具补导 S002：FIXTURE_EMPLOYEE.store_info='S001，S002' 两段都要能解析到档案，下面的 2 行断言才成立
    await importStore(pool, ORG, [
      cleanStore({ _id: 'S001', name: '一号店', region_id: 'R001' }),
      cleanStore({ _id: 'S002', name: '二号店', region_id: 'R002' }),
    ])
    await importProduct(pool, ORG, [{ sourceId: 'P001', name: '商品甲', spec: '500ml', basicQuantity: 10, basicUnitPriceMinor: 1250n }])

    const empStat = await importEmployee(pool, ORG, [cleanEmployee(FIXTURE_EMPLOYEE)])
    expect(empStat).toMatchObject({ table: 'employee', fetched: 1, imported: 1 })

    const tStat = await importTicket(pool, ORG, [cleanTicket(FIXTURE_TICKET)])   // product_name='P001' 命中档案
    expect(tStat.imported).toBe(1)

    // FK 与二义洗清
    const t = await pool.query<{
      product_id: string | null; product_name: string; store_id: string | null; store_name: string;
      basic_unit_price_minor: string; amount_minor: string; code: string; related_order: string; client_request_id: string;
    }>(`select product_id, product_name, store_id, store_name, basic_unit_price_minor, amount_minor, code, related_order, client_request_id
          from aftersales.ticket where org = $1`, [ORG])
    expect(t.rows[0].product_id).not.toBeNull()                 // 'P001' 命中 source_id ⇒ 挂 FK
    expect(t.rows[0].product_name).toBe('商品甲')               // 快照名取档案名，不信源串
    expect(t.rows[0].store_id).not.toBeNull()
    expect(t.rows[0].basic_unit_price_minor).toBe('1250')
    expect(t.rows[0].amount_minor).toBe('20000')
    expect(t.rows[0].client_request_id).toBe('')                // 迁移行不占幂等键位
    // employee_store 拆行 + 主门店 = 串里第一个可解析的（#476：引用列已切 store_code 自然键——
    // 值为无忌 id 的字符串形，见 importEmployee 的头注；存量迁移需另配 id 映射，山海无存量）
    const links = await pool.query<{ store_code: string }>(
      `select es.store_code from aftersales.employee_store es
        join aftersales.employee e on e.id = es.employee_id
       where es.org = $1 order by es.id`, [ORG])
    expect(links.rows).toHaveLength(2)
    // 「不可解析段跳过」的行为此处不锁（S001/S002 都有档案）——由下一条「解析不到档案」用例专门锁
    const emp = await pool.query<{ store_code: string | null }>(
      `select store_code from aftersales.employee where org = $1`, [ORG])
    expect(emp.rows[0].store_code).toBe(links.rows[0].store_code)
  })

  it('store_info 段解析不到档案 ⇒ 只该段跳过：落链 1 行、行照常导入、reasons 记 unresolved_store_ref', async () => {
    await importStore(pool, ORG, [cleanStore({ _id: 'S001', name: '一号店', region_id: 'R001' })])
    const stat = await importEmployee(pool, ORG, [
      cleanEmployee({ ...FIXTURE_EMPLOYEE, store_info: 'S001，S999' }),   // S999 无档案
    ])
    expect(stat).toMatchObject({ fetched: 1, imported: 1, skipped: 0 })   // 行不跳（主门店=S001 可解析）
    expect(stat.reasons['unresolved_store_ref']).toBe(1)                  // 丢的是「链」不是「行」——计数可见，不静默
    const links = await pool.query<{ n: number }>(
      `select count(*)::int as n from aftersales.employee_store where org = $1`, [ORG])
    expect(links.rows[0].n).toBe(1)                                      // 只有 S001 落链
  })

  it('门店一个都映射不上 ⇒ 整行不迁（no_resolved_store），不落 0 门店的「已通过」员工（2026-12-10 人裁）', async () => {
    // 只有一家未映射门店的人：迁进来就是「登记已通过、但哪家店都不能提单」——比不入库更糟。
    const stat = await importEmployee(pool, ORG, [
      cleanEmployee({ ...FIXTURE_EMPLOYEE, _id: '591-900', openId: 'oONLYBAD', store_info: 'S999' }),
    ], { storeCodeMap: new Map([['S001', 'LM001']]) })
    expect(stat).toMatchObject({ fetched: 1, imported: 0, skipped: 1 })
    expect(stat.reasons['no_resolved_store']).toBe(1)
    const rows = await pool.query(`select 1 from aftersales.employee where org = $1`, [ORG])
    expect(rows.rows).toHaveLength(0)
  })

  it('部分门店未映射 ⇒ 行照常导入，只丢该段（与 no_resolved_store 的分界：至少一家店能落）', async () => {
    const stat = await importEmployee(pool, ORG, [
      cleanEmployee({ ...FIXTURE_EMPLOYEE, _id: '591-901', openId: 'oPARTIAL', store_info: 'S001，S999' }),
    ], { storeCodeMap: new Map([['S001', 'LM001']]) })
    expect(stat).toMatchObject({ fetched: 1, imported: 1, skipped: 0 })
    expect(stat.reasons['unresolved_store_ref']).toBe(1)
    expect(stat.reasons['no_resolved_store']).toBeUndefined()
  })

  it('--store-map：门店引用直接落 dim_branch.code；未命中的段计入 unresolved_store_ref（2026-11-23，issue #2729）', async () => {
    const map = new Map([
      ['S001', 'LM001'],
      ['S002', 'LM002'],
    ])
    const stat = await importEmployee(pool, ORG, [
      cleanEmployee({ ...FIXTURE_EMPLOYEE, store_info: 'S001，S002，S999' }), // S999 未映射
    ], { storeCodeMap: map })
    expect(stat).toMatchObject({ fetched: 1, imported: 1, skipped: 0 })
    expect(stat.reasons['unresolved_store_ref']).toBe(1) // 未映射的段可见计数，不静默
    const emp = await pool.query<{ store_code: string }>(
      `select store_code from aftersales.employee where org = $1`, [ORG])
    expect(emp.rows[0].store_code).toBe('LM001') // 主门店 = 第一个映射成功的 dim code
    const links = await pool.query<{ store_code: string }>(
      `select store_code from aftersales.employee_store where org = $1 order by store_code`, [ORG])
    expect(links.rows.map((r) => r.store_code)).toEqual(['LM001', 'LM002']) // 落的是 dim code，不是本地 id/无忌 id
  })

  /** 造一个「线上自己登记过」的员工：source_id 为空（= 不是迁移行）、带 openid、挂 OLDSTORE。 */
  async function seedRegistered(openId = 'oEMP001', status = 'approved'): Promise<number> {
    const old = await pool.query<{ id: string }>(
      `insert into aftersales.employee(org, source_id, name, phone, open_id, approve_status, store_code)
       values ($1, '', '旧名', '13800000000', $2, $3, 'OLDSTORE') returning id`, [ORG, openId, status])
    const oldId = Number(old.rows[0]!.id)
    await pool.query(
      `insert into aftersales.employee_store(org, employee_id, store_code) values ($1, $2, 'OLDSTORE')`,
      [ORG, oldId])
    return oldId
  }
  const STORE_MAP = new Map([['S001', 'LM001'], ['S002', 'LM002']])
  const employeeRows = async () =>
    (await pool.query<{ id: string; source_id: string; name: string; store_code: string; approve_status: string }>(
      `select id, source_id, name, store_code, approve_status from aftersales.employee
        where org = $1 order by id`, [ORG])).rows
  const linkCodes = async (employeeId: number) =>
    (await pool.query<{ store_code: string }>(
      `select store_code from aftersales.employee_store where org = $1 and employee_id = $2 order by store_code`,
      [ORG, employeeId])).rows.map((r) => r.store_code)

  it('无感迁移：已用同一 openid 登记过的员工（source_id 空）被认领，不重复插行（2026-12-10）', async () => {
    // 同一公众号下 openid 不变：移动端「我的登记」按 openid 取 rows[0]——再插一行 = 读到随机一行。
    const oldId = await seedRegistered()

    const stat = await importEmployee(pool, ORG, [cleanEmployee(FIXTURE_EMPLOYEE)], { storeCodeMap: STORE_MAP })
    expect(stat).toMatchObject({ fetched: 1, imported: 1, skipped: 0 })
    expect(stat.reasons['merged_by_openid']).toBe(1)
    expect(stat.reasons['duplicate_openid']).toBeUndefined()        // 不变量：同 openid 只有一行

    const rows = await employeeRows()
    expect(rows).toHaveLength(1)                                     // 没有重复行
    expect(Number(rows[0]!.id)).toBe(oldId)                          // id 不变：工单/绑定都挂在旧 id 上
    expect(rows[0]).toMatchObject({ source_id: '591-001', name: '张三', store_code: 'LM001' })
    expect(await linkCodes(oldId)).toEqual(['LM001', 'LM002'])       // 旧门店链被源侧快照替换
  })

  it('认领留前像审计（同事务）：employee.import.merge 记前后门店集合与状态，不记手机号明文', async () => {
    const oldId = await seedRegistered('oEMP001', 'pending')
    await importEmployee(pool, ORG, [cleanEmployee(FIXTURE_EMPLOYEE)], { storeCodeMap: STORE_MAP })

    const audit = await pool.query<{ actor: string; target: string; detail: Record<string, unknown> }>(
      `select actor, target, detail from aftersales.audit
        where org = $1 and action = 'employee.import.merge'`, [ORG])
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0]).toMatchObject({ actor: IMPORT_ACTOR, target: String(oldId) })
    expect(audit.rows[0]!.detail).toEqual({
      sourceId: '591-001',
      before: { name: '旧名', approveStatus: 'pending', storeCode: 'OLDSTORE', storeCodes: ['OLDSTORE'] },
      after: { name: '张三', approveStatus: 'approved', storeCode: 'LM001', storeCodes: ['LM001', 'LM002'] },
    })
    expect(JSON.stringify(audit.rows[0]!.detail)).not.toContain('13800000000')
  })

  it('认领后重跑幂等：行数不变、不再计 merged_by_openid、不追加审计、门店链收敛', async () => {
    const oldId = await seedRegistered()
    const rowsIn = [cleanEmployee(FIXTURE_EMPLOYEE)]
    const first = await importEmployee(pool, ORG, rowsIn, { storeCodeMap: STORE_MAP })
    // 重跑时源侧门店变了（快照语义）：已认领行走普通 upsert，门店链跟着源走
    const second = await importEmployee(pool, ORG, [
      cleanEmployee({ ...FIXTURE_EMPLOYEE, store_info: 'S002' }),
    ], { storeCodeMap: STORE_MAP })

    expect(first.reasons['merged_by_openid']).toBe(1)
    expect(second.reasons['merged_by_openid']).toBeUndefined()
    const rows = await employeeRows()
    expect(rows).toHaveLength(1)
    expect(Number(rows[0]!.id)).toBe(oldId)
    expect(await linkCodes(oldId)).toEqual(['LM002'])
    const audit = await pool.query(
      `select 1 from aftersales.audit where org = $1 and action = 'employee.import.merge'`, [ORG])
    expect(audit.rows).toHaveLength(1)
  })

  it('同批两行同 openid（源 id 不同）⇒ 各插一行，但 duplicate_openid 计数可见（不静默）', async () => {
    const stat = await importEmployee(pool, ORG, [
      cleanEmployee({ ...FIXTURE_EMPLOYEE, _id: '591-001', openId: 'oDUP' }),
      cleanEmployee({ ...FIXTURE_EMPLOYEE, _id: '591-002', openId: 'oDUP' }),
    ], { storeCodeMap: STORE_MAP })
    expect(stat.imported).toBe(2)
    expect(stat.reasons['merged_by_openid']).toBeUndefined()
    expect(stat.reasons['duplicate_openid']).toBe(1)                 // 1 个 openid 有 2 行 ⇒ 必须人工合并
  })

  it('没有 openid 的行照常导入，但计 no_openid（移动端认不出这个人）', async () => {
    const stat = await importEmployee(pool, ORG, [cleanEmployee({ ...FIXTURE_EMPLOYEE, openId: '' })], {
      storeCodeMap: STORE_MAP,
    })
    expect(stat.imported).toBe(1)
    expect(stat.reasons['no_openid']).toBe(1)
  })

  it('认领预检（只读）：apply 前看见将认领谁、门店怎么变；不写库；apply 后为空', async () => {
    const oldId = await seedRegistered()
    const rowsIn = [cleanEmployee(FIXTURE_EMPLOYEE)]

    const plan = await planEmployeeClaims(pool, ORG, rowsIn, { storeCodeMap: STORE_MAP })
    expect(plan).toEqual([{
      employeeId: oldId,
      sourceId: '591-001',
      before: { approveStatus: 'approved', storeCodes: ['OLDSTORE'] },
      after: { approveStatus: 'approved', storeCodes: ['LM001', 'LM002'] },
    }])
    // 预检没动库：仍是未认领的原样
    expect(await employeeRows()).toMatchObject([{ source_id: '', name: '旧名', store_code: 'OLDSTORE' }])
    expect(await linkCodes(oldId)).toEqual(['OLDSTORE'])

    await importEmployee(pool, ORG, rowsIn, { storeCodeMap: STORE_MAP })
    expect(await planEmployeeClaims(pool, ORG, rowsIn, { storeCodeMap: STORE_MAP })).toEqual([])
  })

  it('认领预检：源侧门店全部未映射 ⇒ after.storeCodes 为空（CLI 据此在 apply 前拒绝，防把线上门店清空）', async () => {
    await seedRegistered()
    const plan = await planEmployeeClaims(pool, ORG, [cleanEmployee(FIXTURE_EMPLOYEE)], {
      storeCodeMap: new Map(),                                           // 一个都没映射
    })
    expect(plan[0]!.before.storeCodes).toEqual(['OLDSTORE'])
    expect(plan[0]!.after.storeCodes).toEqual([])
  })

  it('未知状态/类型 ⇒ 整行跳过记因，绝不落库为 pending（T3/T5 的前提）', async () => {
    const stat = await importTicket(pool, ORG, [
      cleanTicket({ ...FIXTURE_TICKET, _id: 'wo-x1', status: '神秘态' }),
      cleanTicket({ ...FIXTURE_TICKET, _id: 'wo-x2', after_sales_type: '第四种' }),
      cleanTicket(FIXTURE_TICKET),
    ])
    expect(stat).toMatchObject({ fetched: 3, imported: 1, skipped: 2 })
    expect(stat.reasons['unknown_status']).toBe(1)
    expect(stat.reasons['unknown_amount_type']).toBe(1)
    const rows = await pool.query<{ n: number; status: string }>(
      `select count(*)::int as n, max(status) as status from aftersales.ticket where org = $1 and source_id <> ''`, [ORG])
    expect(rows.rows[0]).toEqual({ n: 1, status: 'completed' })           // 落库的只有可映射行——未知态从未变 pending
  })

  it('幂等重跑：同批再导一遍 = 行数不变、字段被覆盖更新（source_id 是幂等位）', async () => {
    await importRegion(pool, ORG, [{ sourceId: 'R001', name: '华东' }])
    await importRegion(pool, ORG, [{ sourceId: 'R001', name: '华东新区' }])   // 重跑带 drifted 值
    const rows = await pool.query<{ n: number; name: string }>(
      `select count(*)::int as n, max(name) as name from aftersales.region where org = $1 and source_id <> ''`, [ORG])
    expect(rows.rows[0]).toEqual({ n: 1, name: '华东新区' })
  })

  it('缺 source_id 的行跳过并记原因（不打断整批）', async () => {
    const stat = await importRule(pool, ORG, [cleanRule({ ...FIXTURE_RULE, _id: '' }), cleanRule(FIXTURE_RULE)])
    expect(stat).toMatchObject({ fetched: 2, imported: 1, skipped: 1 })
    expect(stat.reasons['no_source_id']).toBe(1)
  })

  it('not-null 时间列的缺值不炸批：ticket/approval 缺全部时间键 → created_at 落当前时刻', async () => {
    // *.created_at 是 not null 列：clean 产物可为 null（源缺值），原样传 NULL 会 23502 打断整批。
    // 此处按 `?? new Date()` 收口到列缺省语义（迁移时刻），与「未知枚举跳行」不冲突——
    // 枚举错值是语义事故，时间缺值只是未录。（refund_ratio 缺值已改跳行/守卫语义，见下两条用例。）
    const { create_time: _noTime, ...noTime } = FIXTURE_TICKET   // 拿掉全部时间键的源行（destructure 比 delete 类型干净）
    const tStat = await importTicket(pool, ORG, [cleanTicket(noTime)])
    expect(tStat.imported).toBe(1)
    const t = await pool.query<{ created_at: Date }>(
      `select created_at from aftersales.ticket where org = $1 and source_id <> ''`, [ORG])
    expect(t.rows[0].created_at).not.toBeNull()

    const aStat = await importEmployeeApproval(pool, ORG, [cleanEmployeeApproval({ ...FIXTURE_EMPLOYEE_APPROVE, ctime: '', _ctime: '' })])
    expect(aStat.imported).toBe(1)
    const a = await pool.query<{ created_at: Date }>(
      `select created_at from aftersales.employee_approval where org = $1 and source_id <> ''`, [ORG])
    expect(a.rows[0].created_at).not.toBeNull()
  })

  it('规则缺 refund_ratio ⇒ 跳行记因 missing_refund_ratio，绝不静默落 0（2026-09-22 裁决①）', async () => {
    // 「没有比例的规则」落 0 = 替业务写死「无退款」——与未知枚举跳行同一条 skip 哲学。
    const stat = await importRule(pool, ORG, [cleanRule({ ...FIXTURE_RULE, refund_ratio: null })])
    expect(stat).toMatchObject({ fetched: 1, imported: 0, skipped: 1 })
    expect(stat.reasons['missing_refund_ratio']).toBe(1)
    const rows = await pool.query<{ n: number }>(
      `select count(*)::int as n from aftersales.ticket_rule where org = $1 and source_id <> ''`, [ORG])
    expect(rows.rows[0].n).toBe(0)                                        // 该行从未落库，更没落成 0.0000
  })

  it('重跑：库内已有比例、源侧同 source_id 行缺该字段 ⇒ 比例保持库内值不降级（裁决②）', async () => {
    await importRule(pool, ORG, [cleanRule(FIXTURE_RULE)])                // 首跑落 0.05
    const stat = await importRule(pool, ORG, [
      cleanRule({ ...FIXTURE_RULE, refund_ratio: null, name: '改名重跑' }), // 重跑：源缺比例 + drifted 名
    ])
    expect(stat).toMatchObject({ fetched: 1, imported: 1, skipped: 0 })   // 已存在行不跳——走的 DO UPDATE
    const rows = await pool.query<{ name: string; refund_ratio: string }>(
      `select name, refund_ratio::text as refund_ratio from aftersales.ticket_rule where org = $1 and source_id <> ''`, [ORG])
    expect(rows.rows[0].name).toBe('改名重跑')                            // update 确实执行了（不是整行跳过）
    expect(rows.rows[0].refund_ratio).toBe('0.0500')                      // 源缺值绝不把库内非空值降级
  })

  it('employee_approval 走 004 的 source_id 幂等位', async () => {
    await importEmployeeApproval(pool, ORG, [cleanEmployeeApproval(FIXTURE_EMPLOYEE_APPROVE)])
    await importEmployeeApproval(pool, ORG, [cleanEmployeeApproval(FIXTURE_EMPLOYEE_APPROVE)])
    const rows = await pool.query<{ n: number }>(
      `select count(*)::int as n from aftersales.employee_approval where org = $1 and source_id <> ''`, [ORG])
    expect(rows.rows[0].n).toBe(1)
  })
})
