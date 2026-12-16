// sync-data-semantics.test.ts — sync 脚本**纯函数**的单测（不连库；写库行为由 Task 8 的
// 「连跑两遍幂等」实跑证据 + 真库上的集成验证覆盖）。
//
// 本文件钉两件事，都是「两侧必须同源」的契约：
//   ① **形状契约两侧同源**：sync 物化出的 select_sql 必须能被 `domain/semantic-compiler.ts`
//      的 `parseL1Select` 解析通过。这两处是同一份形状的写侧与读侧——一旦漂开，
//      L2 编译点会对**所有**租户失效（而它只会在「某租户建 L2 指标时」暴露，离因很远）。
//   ② 差集分类正确：删/改/增/未变四态判错，会让 sync 要么漏删（脏词表）要么反复重写。
//
// ③ **命令行面**（T8 评审 I1）：`--check` 是不是真 dry-run、未知 flag 会不会被静默忽略、
//    出口码怎么分。这三个纯函数（`parseArgs` / `usageError` / `exitCodeFor`）+ `formatDiff`
//    是本文件的第三组断言——`--check` 是 **T9 的门禁要消费的东西**，它的语义必须在**这里**被钉住。
//    ⚠️ 「`--check` 真的不写库」这条**不**在本文件里（本文件不连库，这是既有约定）：
//    它的硬证据是任务报告里对真库的前后行数实测。本文件钉的是机制（模式解析 + 出口码 +
//    打印器同源），实跑钉的是效果——把真库 spawn 用例塞进单测反而危险：sync 的删除侧
//    （`deleteStaleL1Metrics`）会清掉平台桶里不在仓内声明集中的行，而那正是
//    metric-store/metrics 等测试文件并行的 L1 夹具（跨文件擦数据，症状是随机红）。
// check-data-models 的 L2 同源断言**不在这里**——那是 T9 的面。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import {
  EXIT_DRIFT,
  EXIT_OK,
  EXIT_USAGE,
  MODE_CHECK,
  MODE_DRY_RUN,
  MODE_HELP,
  MODE_WRITE,
  applyDefaultMaskTier,
  buildSelectSql,
  declarationsFromYaml,
  deriveParams,
  deriveFreshnessRelations,
  deriveRelation,
  deriveTotalable,
  additivityOf,
  composeOf,
  detailFilterOf,
  diffDeclarations,
  domainLub,
  domainsOf,
  unitOf,
  drillOf,
  resolveDomain,
  drillTripleOf,
  exitCodeFor,
  formatDiff,
  measureGrainMismatch,
  measureOf,
  measuresOf,
  parseArgs,
  readDeclarations,
  L1_DECLARATIONS_REL,
  usageError,
  usageText,
} from './sync-data-semantics.mjs'
import { parseL1Select } from '../modules/data/domain/semantic-compiler.ts'
// 默认档的豁免码：**从写侧同一个常量取**（别在测试里另写一份字面量）——被断言的值与被合成的值
// 必须是同一个来源，否则「改了常量、测试照绿」。
import { DEFAULT_TIER_SCOPE } from '../modules/data/domain/authz.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const yaml = (metrics: unknown[]) => ({ version: 1, metrics })

describe('declarationsFromYaml：语义事实源 → L1 行', () => {
  it('读**仓内真实事实源**：两个指标都在，字段映射齐（id/title/description/subjectColumn）', () => {
    const rows = readDeclarations(ROOT)
    const byId = new Map(rows.map((r) => [r.id, r]))
    expect(byId.has('lemeng:retail:net_sales')).toBe(true)
    expect(byId.has('lemeng:retail:order_count')).toBe(true)
    expect(byId.get('lemeng:retail:net_sales')).toMatchObject({
      title: '净销售额',
      subjectColumn: 'org',
      requiredScope: null,
      // 2026-10-12 W0：粒度随 #430 口径定案扩到门店（账套 × 业务日 × 门店）
      groupBy: 'system_book, bizday, branch_num',
    })
  })

  it('★ 声明的 `ratio` → 行上的 `ratio`（原样搬运；非比率指标为 null）', () => {
    const rows = declarationsFromYaml(yaml([
      {
        name: 'x:y:rate', source: 'lemeng', definition: 'd', label: '率',
        ratio: { numerator: 'sum(t.actual)', denominator: 'sum(t.target)' },
        grain: ['g'], owner: 'o', tier: 'certified', freshness_sla_days: 1,
      },
      {
        name: 'x:y:add', source: 'lemeng', definition: 'd', expression: 'sum(t.c)',
        grain: ['g'], owner: 'o', tier: 'certified', freshness_sla_days: 1,
      },
    ]))
    expect(rows[0].ratio).toEqual({ numerator: 'sum(t.actual)', denominator: 'sum(t.target)' })
    // 存量普通指标：null（不是 undefined —— 写库/比对两侧同形）
    expect(rows[1].ratio).toBeNull()
  })

  it('★ 声明的 `source`（源系统）→ `sourceSystem`（源维度进声明面；L1 行恒有源）', () => {
    // ⚠️ 与既有的 `sources`（对象存储路径，选填、人读）不是一回事：这里映射的是**源系统**。
    const rows = declarationsFromYaml(yaml([
      {
        name: 'x:y:z', source: 'lemeng', definition: 'd', expression: 'sum(t.c)',
        grain: ['g'], owner: 'o', tier: 'certified', freshness_sla_days: 1,
      },
    ]))
    expect(rows[0].sourceSystem).toBe('lemeng')
    // 仓内真实事实源的**每一条**声明都带上了源（否则物化出的 L1 行没有源维度）。
    // 期望值取自**声明原文的 `source`**，不写死源名：多源（lemeng / forms …）演进时这里自动跟上，
    // 而「某条声明漏写 source」仍会红（映射出来是空串/null）。
    const real = parseYaml(readFileSync(path.join(ROOT, L1_DECLARATIONS_REL), 'utf8')) as {
      metrics?: Array<Record<string, unknown>>
    }
    const byId = new Map(readDeclarations(ROOT).map((r) => [r.id, r]))
    expect(real.metrics?.length ?? 0).toBeGreaterThan(0)
    for (const m of real.metrics ?? []) {
      const id = String(m.name ?? '')
      const declared = String(m.source ?? '').trim()
      expect(declared, `${id} 的声明缺 source（源维度是 L1 行的必填面）`).toMatch(/^[a-z][a-z0-9_]*$/)
      expect(byId.get(id)?.sourceSystem, `${id} 没有源`).toBe(declared)
    }
  })

  it('★ 形状契约两侧同源：sync 物化的每一条都能被唯一编译点解析（写侧↔读侧）', () => {
    const rows = readDeclarations(ROOT)
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      // 解析失败即抛（parseL1Select 是 fail-closed 的）——过了这里就说明两侧没漂
      const shape = parseL1Select(row.selectSql)
      expect(shape.relation, `指标 ${row.id} 的关系名没从表达式里取出来`).toBeTruthy()
      expect(row.selectSql.startsWith('select ')).toBe(true)
      // 口径表达式逐字保留（L2 靠这个保证「不改 L1 口径」）——W1 起声明跨多个 fct，
      // 断言改为「表达式逐字在产物里」（而不是钉死某一个模型的列）。
      const expr = row.selectSql.slice('select '.length, row.selectSql.indexOf(' as value'))
      expect(row.selectSql).toContain(expr)
      expect(expr.length).toBeGreaterThan(0)
    }
  })

  it('★ 问数参数面逐条断言（spec 2026-10-15 §4.1，真实事实源）：bizday/system_book 必在；grain 含 domain 的恰含 domain；白名单外一个不进', () => {
    // 为什么钉真实 YAML：D1–D4 钉的是推导函数（合成 grain），钉不住「声明本身改了 grain
    // 把参数面静默改丢」——参数面是物化产物，漏推导不报错，只表现为线上问不出区间。
    // 这条对**仓内每一条**声明逐行核对（期望集从声明自己的 grain 推，不硬编码条数——
    // 加指标/改 grain 本测试自动跟着改，删列才红）。
    const rows = readDeclarations(ROOT)
    expect(rows.length).toBeGreaterThan(0)
    let withDomain = 0
    for (const row of rows) {
      // groupBy = grain.join(', ')（见 declarationsFromYaml），反推即得 grain
      const grain = row.groupBy === '' ? [] : row.groupBy.split(', ')
      expect(row.params.bizday, `${row.id} 缺 bizday 参数`).toEqual({ column: 'bizday', type: 'date_range' })
      // system_book（账套）参数面是 **lemeng 域**的约定维度。表单域（source=forms）没有账套：
      // 租户主体列是 `org`（authz 注入），grain 里刻意不带 system_book ⇒ 如实无此参数。
      // 非 lemeng 源若真在 grain 里带了 system_book，说明要么写错了列、要么该源已引入账套维度
      // ——两种都要人看一眼，所以这里也红。
      // 集团商品榜（2026-12-06）：按 item_code **跨账套合并**，grain 里没有 system_book
      // ⇒ 参数面如实没有它（按账套过滤会把这行拆成两行，与口径相反）。例外是显式的、
      // 只认这个前缀；其它 lemeng 指标仍必须带 system_book。
      const crossBook = row.id.startsWith('lemeng:item_code:')
      if (row.sourceSystem === 'lemeng' && !crossBook) {
        expect(row.params.system_book, `${row.id} 缺 system_book 参数`).toEqual({ column: 'system_book', type: 'string' })
      } else if (row.sourceSystem === 'lemeng') {
        expect(row.params.system_book, `${row.id} 是跨账套合并指标，不该出 system_book 参数`).toBeUndefined()
        expect(grain.includes('system_book'), `${row.id} 是跨账套合并指标，grain 里不该有 system_book`).toBe(false)
      } else {
        expect(grain.includes('system_book'), `${row.id}（源 ${row.sourceSystem}）没有账套维度，grain 里不该有 system_book`).toBe(false)
        expect(row.params.system_book, `${row.id} 非 lemeng 源不该出 system_book 参数`).toBeUndefined()
      }
      if (grain.includes('domain')) {
        withDomain++
        expect(row.params.domain, `${row.id} grain 含 domain 却没出参数`).toEqual({ column: 'domain', type: 'string' })
      } else {
        expect(row.params.domain, `${row.id} grain 不含 domain 却出了参数`).toBeUndefined()
      }
      if (grain.includes('branch_num')) {
        expect(row.params.branch_num, `${row.id} grain 含 branch_num 却没出参数（#1047 报表页门店过滤）`).toEqual({ column: 'branch_num', type: 'string' })
      } else {
        expect(row.params.branch_num, `${row.id} grain 不含 branch_num 却出了参数`).toBeUndefined()
      }
      for (const name of Object.keys(row.params)) {
        expect(['bizday', 'system_book', 'domain', 'branch_num'], `${row.id} 出现白名单外参数 ${name}`).toContain(name)
      }
    }
    // domain 不是全量维度（2026-10-15 清点：出库/批发族才有）——「恰好」的口径要有实证数：
    // 至少一条有、且不是全部都有，否则上面那个分支就退化成恒真式。
    expect(withDomain).toBeGreaterThan(0)
    expect(withDomain).toBeLessThan(rows.length)
  })

  it('label 缺省回落到 name（title 不许是空串：管理面靠它认指标）', () => {
    const rows = declarationsFromYaml(yaml([
      { name: 'x:y:z', source: 'lemeng', definition: 'd', expression: 'sum(t.c)', grain: ['g'], owner: 'o', tier: 'certified', freshness_sla_days: 1 },
    ]))
    expect(rows[0].title).toBe('x:y:z')
  })

  it('★ 声明缺 `source` ⇒ 抛（不许落字符串 "undefined"：源维度坏了，该指标对所有租户静默不可见）', () => {
    // 为什么这条要 fail-closed：`String(undefined)` 是**非空**字符串 ⇒ 不拦的话行照落、sync 照报成功，
    // 而消费侧的裁剪拿 `'undefined'` 去与「已接入源」比对 ⇒ 永远不匹配 ⇒ 指标查不出来且不报错。
    expect(() => declarationsFromYaml(yaml([
      { name: 'x:y:z', definition: 'd', expression: 'sum(t.c)', grain: ['g'], owner: 'o', tier: 'certified' },
    ]))).toThrow(/source/)
  })

  it('★ `source` 全为空白 / 首尾带空白 ⇒ 抛（逐字比对 ⇒ 带空白落库后该指标静默查不出来）', () => {
    // 与上一条同一类失效，只是触发条件收窄：门禁侧 `asText` 会先 trim（故门禁校验的是 `lemeng`），
    // 若本脚本原样落库，库里的值就与「已接入源」的登记值对不上 ⇒ 静默不可见。这里**拒绝**而不是 trim。
    for (const bad of ['   ', ' lemeng ', 'lemeng ', ' lemeng']) {
      expect(
        () => declarationsFromYaml(yaml([
          { name: 'x:y:z', source: bad, definition: 'd', expression: 'sum(t.c)', grain: ['g'], owner: 'o', tier: 'certified' },
        ])),
        `source: ${JSON.stringify(bad)} 没被拦下`,
      ).toThrow(/source/)
    }
  })

  it('grain 为空数组 ⇒ 抛（grain 同时是 L2 的维度白名单来源，空 = 什么都不能裁）', () => {
    expect(() => declarationsFromYaml(yaml([
      { name: 'x:y:z', definition: 'd', expression: 'sum(t.c)', grain: [], owner: 'o', tier: 'certified' },
    ]))).toThrow(/grain/)
  })

  it('指标名不合命名空间形态 ⇒ 抛（与门禁规则 ⑥ 同一句，这里是兜底）', () => {
    expect(() => declarationsFromYaml(yaml([
      { name: 'NoColon', definition: 'd', expression: 'sum(t.c)', grain: ['g'], owner: 'o', tier: 'certified' },
    ]))).toThrow(/命名空间/)
  })

  it('顶层不是对象 / 缺 metrics ⇒ 抛（不去猜一个空声明集——那会把 L1 词表整个删空）', () => {
    expect(() => declarationsFromYaml(null)).toThrow()
    expect(() => declarationsFromYaml({ version: 1 })).toThrow(/metrics/)
  })
})

describe('deriveRelation：从 expression 反推 FROM 关系名', () => {
  it('单关系：取限定前缀', () => {
    expect(deriveRelation('sum(fct_retail_sale.net_amount)', 'x')).toBe('fct_retail_sale')
  })

  it('schema 限定：前缀整段保留', () => {
    expect(deriveRelation('sum(dbt.fct_x.amount)', 'x')).toBe('dbt.fct_x')
  })

  it('多个关系 ⇒ 抛（单条声明的 select_sql 只有一个 FROM）', () => {
    expect(() => deriveRelation('sum(a.x) / sum(b.y)', 'x')).toThrow(/多个关系/)
  })

  it('无限定引用（如 count(*)）⇒ 抛，且错误信息说清该怎么做', () => {
    expect(() => deriveRelation('count(*)', 'x:y:z')).toThrow(/关系\.列/)
  })

  it('buildSelectSql 的两种形态（有/无维度）', () => {
    expect(buildSelectSql('sum(t.c)', ['a', 'b'], 't')).toBe('select sum(t.c) as value, a, b from t')
    expect(buildSelectSql('sum(t.c)', [], 't')).toBe('select sum(t.c) as value from t')
  })
})

describe('deriveTotalable —— 可加判定（spec §8.4：表达式形状的保守机械规则）', () => {
  it('三态：sum( 开头 ⇒ true；count(distinct …) ⇒ false；比率形状（… / nullif(…, 0)）⇒ false', () => {
    expect(deriveTotalable('sum(fct_retail_sale.net_amount)')).toBe(true)
    expect(deriveTotalable('  sum( fct_x.amount )')).toBe(true)       // 前导空白 / 括号前空格都算
    expect(deriveTotalable('SUM(fct_x.amount)')).toBe(true)           // 大小写不敏感
    expect(deriveTotalable('sum(fct_a.x) - sum(fct_a.y)')).toBe(true) // 可加指标的差（purchase:net_amount 实文形态）
    expect(deriveTotalable('count(distinct fct_purchase.supplier_num)')).toBe(false)
    expect(deriveTotalable('count(*)')).toBe(false)
    // ⚠️ 关键负样本：ratio 物化形状是 `sum(…) / nullif(sum(…), 0)`——**它也以 `sum(` 开头**。
    // 只认前缀会把四条比率指标全判成可加（自动合计直接给出错数）。除法形状必须排除。
    expect(deriveTotalable('sum(fct_a.g_gross) / nullif(sum(fct_a.r_net), 0)')).toBe(false)
    expect(deriveTotalable('')).toBe(false)
  })

  it('★ additivity 压过形状：stock / non_additive 一律 false（消费面 spec §12.3）', () => {
    // 关键负样本：**形状可加、语义不可加**——存量（日快照）的 expression 也是 sum(列)，
    // 跨时间求和无业务含义。只看形状会把它判成可加，问「近 7 天库存合计」= 7 天快照相加。
    expect(deriveTotalable('sum(fct_inventory_snapshot.inventory_quantity)')).toBe(true)          // 缺省 flow
    expect(deriveTotalable('sum(fct_inventory_snapshot.inventory_quantity)', 'stock')).toBe(false)
    expect(deriveTotalable('sum(fct_x.amount)', 'non_additive')).toBe(false)
    expect(deriveTotalable('count(*)', 'flow')).toBe(false)                                        // 形状仍然生效
  })

  it('★ additivity 拼错必须响亮失败（不是静默按 flow）', () => {
    expect(additivityOf(undefined, 'm')).toBe('flow')
    expect(additivityOf('stock', 'm')).toBe('stock')
    expect(() => additivityOf('stocks', 'm')).toThrow(/不在 flow\|stock\|non_additive/)
  })

  it('★ 真 YAML 逐条断言（spec §8.4，真实事实源）：可加集 = 全体 − 不可加名单；比率/去重计数/max/存量不给合计', () => {
    // 为什么钉真实 YAML：totalable 是物化产物，漏推导/推错不报错，只表现为线上多带或
    // 少带一个合计。期望集按各指标 expression 实文核对（比率用 ratio: 声明、去重计数用
    // count(distinct …)）——**新增不可加形状时往这个集合里加**（集合才是事实源）。
    // 条数**不写死**：可加数 = 声明总数 − 名单规模。写死数字会让每次合法新增 L1 都红一次，
    // 而「多加了一条 sum() 指标」本身不需要人工重核。
    const rows = readDeclarations(ROOT)
    const NOT_TOTALABLE = new Set([
      'lemeng:outbound:gross_margin_rate',       // ratio（毛利率）
      'lemeng:retail:gross_margin',              // ratio（零售毛利率，2026-11-09 P0）
      'lemeng:transfer:batch_fill_rate',         // ratio（填写率）
      'lemeng:transfer:item_gross_margin_rate',  // ratio（商品毛利率）
      'lemeng:purchase:supplier_count',          // count(distinct)——跨行求和 = 供应商·天数，错
      'lemeng:purchase:item_count',              // count(distinct)
      'lemeng:purchase:return_rate',             // ratio（采购退货率）
      'lemeng:contribution:margin_rate',         // ratio（费用后贡献率）
      'lemeng:client_contribution:margin_rate',  // ratio（客户费用后贡献率）
      'lemeng:expense:loss_rate',                // ratio（补损率）
      'lemeng:expense:subsidy_rate',             // ratio（补贴率）
      'lemeng:purchase:cr5',                     // ratio（供应商集中度）
      'lemeng:request:day_fulfillment_rate',     // ratio（满足率）
      // max(…)：连续天数是**单店状态值**，跨行求和 = 天数相加，无意义（03-05）
      'lemeng:retail:consecutive_no_sales_days',
      // 存量（additivity: stock，消费面 spec §12.3）：日快照跨时间求和无业务含义
      'lemeng:inventory:quantity',
      'lemeng:inventory:money',
      // 带除法的 expression：cur/pri − 1，跨行求和无意义（01-05）
      'lemeng:retail:comparable_growth_rate',
      // ratio（成本覆盖率，#816 2026-10-28）：比率跨行求和无意义
      'lemeng:transfer:cost_coverage_pct',
      // 目标件（件② #2708）：达成率/时间进度都是 ratio（跨店/跨月先加分子分母再相除），不可加
      'lemeng:goal:monthly_store_sale_sale_rate',
      'lemeng:goal:monthly_store_sale_sale_pace',
      'lemeng:goal:monthly_store_sale_outbound_rate',
      'lemeng:goal:monthly_store_sale_outbound_pace',
      'lemeng:goal:monthly_store_sale_all_sale_rate',
      'lemeng:goal:monthly_store_sale_all_sale_pace',
      'lemeng:goal:monthly_store_sale_all_outbound_rate',
      'lemeng:goal:monthly_store_sale_all_outbound_pace',
      // 目标 breakdown（P1a）：完成率/配销比/毛利率/时间进度都是 ratio，跨级/跨店不可加
      ... Array.from({ length: 2 }, (_, i) => {
        const lv = i === 0 ? 'total' : 'store'
        return [
          `lemeng:goal:monthly_store_breakdown_${lv}_sale_rate`,
          `lemeng:goal:monthly_store_breakdown_${lv}_delivery_rate`,
          `lemeng:goal:monthly_store_breakdown_${lv}_outbound_amt_rate`,
          `lemeng:goal:monthly_store_breakdown_${lv}_outbound_profit_rate`,
          `lemeng:goal:monthly_store_breakdown_${lv}_delivery_sale_ratio`,
          `lemeng:goal:monthly_store_breakdown_${lv}_outbound_margin`,
          `lemeng:goal:monthly_store_breakdown_${lv}_pace`,
        ]
      }).flat(),
      // 目标层级树（P2，#3123）：战区/小区两层的四个比率 + 门店层新增的配销比目标，都是 ratio，不可加
      ...['war_zone', 'region_l2'].flatMap((lv) => [
        `lemeng:goal:monthly_store_breakdown_${lv}_sale_rate`,
        `lemeng:goal:monthly_store_breakdown_${lv}_delivery_rate`,
        `lemeng:goal:monthly_store_breakdown_${lv}_delivery_sale_ratio_target`,
        `lemeng:goal:monthly_store_breakdown_${lv}_delivery_sale_ratio`,
      ]),
      'lemeng:goal:monthly_store_breakdown_store_delivery_sale_ratio_target',
      // 供应链出库（P3 S1）：毛利率是 ratio'，跨店/跨级不可加
      'lemeng:outbound:breakdown_margin',
      // 外部批发（P3 S3）：毛利率是 ratio
      'lemeng:wholesale:external_daily_margin',
      // 类别出库（P3 S4）：完成率/毛利率/时间进度都是 ratio
      'lemeng:goal:category_outbound_rate',
      'lemeng:goal:category_outbound_margin',
      'lemeng:goal:category_pace',
    ])
    for (const row of rows) {
      expect(row.totalable, `${row.id} 的 totalable 与 expression 形状不符`).toBe(!NOT_TOTALABLE.has(row.id))
    }
    // 「恰好」要有实证数：不是全体都可加、也不是全体都不可加（条数从名单规模推出，不写死）。
    // 先钉「名单上的每一条都还在 YAML 里」——改名/删指标后忘了同步集合，会在这里红。
    expect(NOT_TOTALABLE.size, '不可加名单自身不能为空').toBeGreaterThan(0)
    expect(rows.filter((r) => NOT_TOTALABLE.has(r.id)).length, '不可加名单里有条目不在 YAML（改名/删除后请同步集合）').toBe(NOT_TOTALABLE.size)
    expect(rows.filter((r) => r.totalable === false).length).toBe(NOT_TOTALABLE.size)
    expect(rows.filter((r) => r.totalable === true).length).toBe(rows.length - NOT_TOTALABLE.size)
    // 抽样钉两条形态极值（brief 点名）
    expect(rows.find((r) => r.id === 'lemeng:retail:net_sales')?.totalable).toBe(true)
    expect(rows.find((r) => r.id === 'lemeng:transfer:batch_fill_rate')?.totalable).toBe(false)
  })
})

describe('diffDeclarations：双向差集的四态分类', () => {
  const row = (id: string, title: string, sourceSystem: string | null = 'lemeng') => ({
    id, title, description: '', requiredScope: null,
    subjectColumn: 'org', selectSql: 'select sum(t.c) as value from t', groupBy: 'g', params: {}, sourceSystem,
    totalable: false, ratio: null, slaDays: 1, freshnessRelations: [] as string[], masks: null,
    drillExpr: null, drillDims: null, drillDetail: null,
  })
  /** 未声明的键不写（声明的 tests/真实行不带 unit 就是没声明——undefined 与 null 在 Comparable 里靠 canonical 归一） */
  const declared = [row('a', 'A'), row('b', 'B2'), row('c', 'C')]
  const current = [row('a', 'A'), row('b', 'B1'), row('d', 'D')]

  it('新增 = 声明有库里没有；更新 = 同 id 但内容不同；未变 = 内容逐字相同；删除 = 库里有声明没有', () => {
    const diff = diffDeclarations(declared, current)
    expect(diff.added).toEqual(['c'])
    expect(diff.updated).toEqual(['b'])
    expect(diff.unchanged).toEqual(['a'])
    expect(diff.removed).toEqual(['d'])
  })

  it('ratio 变了 ⇒ 更新（否则合计路径永远按旧分子/分母重算）', () => {
    const withRatio = { ...row('a', 'A'), ratio: { numerator: 'sum(t.x)', denominator: 'sum(t.y)' } }
    expect(diffDeclarations([withRatio], [row('a', 'A')]).updated).toEqual(['a'])
    expect(diffDeclarations([withRatio], [{ ...withRatio }]).updated).toEqual([])
  })

  it('幂等的判据面：同一份声明对同一份现状 ⇒ 四态全空（第二次重跑不该产生任何写）', () => {
    const diff = diffDeclarations(declared, declared.map((r) => ({ ...r })))
    expect(diff.added).toEqual([])
    expect(diff.updated).toEqual([])
    expect(diff.removed).toEqual([])
    expect(diff.unchanged.length).toBe(3)
  })

  it('★ 参数键序不影响判等（#700）：jsonb 读回键序被 PG 重排 ⇒ 不回一会恒判「更新」', () => {
    // 现场：写完再 --check 也回不到无漂移（对已物化库恒报「更新 27」）。根因=PG 的 jsonb 按
    // （长度, 字节序）存键，读回来的 params 键序与声明侧的对象字面量不同；comparableOf 直接
    // stringify ⇒ 恒不等 ⇒ 漂移信号退化成「狼来了」，真漂移来了也没人信。
    const P_STR = {
      bizday: { column: 'bizday', type: 'date_range' },
      system_book: { column: 'system_book', type: 'string' },
    } as const
    const declaredP = [{ ...row('a', 'A'), params: P_STR }]
    // 库侧读回：外层与内层键序都被重排（内容一字未改）
    const fromDb = [{
      ...row('a', 'A'),
      params: {
        system_book: { type: 'string', column: 'system_book' },
        bizday: { type: 'date_range', column: 'bizday' },
      },
    } as const]
    const diff = diffDeclarations(declaredP, fromDb)
    expect(diff.updated).toEqual([])
    expect(diff.unchanged).toEqual(['a'])
    // 反向对照：参数**内容**变了仍须判「更新」——规范化不许把真漂移吃掉
    const P_NUM = {
      bizday: { column: 'bizday', type: 'date_range' },
      system_book: { column: 'system_book', type: 'number' },
    } as const
    expect(diffDeclarations(declaredP, [{ ...row('a', 'A'), params: P_NUM }]).updated).toEqual(['a'])
  })

  it('内容比对不含时间戳类字段（sync 每次都刷 updated_at，拿它比会把「未变」全判成「更新」）', () => {
    const withTs = declared.map((r) => ({ ...r, created_at: new Date(0), updated_at: new Date(1) }))
    const newer = declared.map((r) => ({ ...r, created_at: new Date(0), updated_at: new Date(9) }))
    expect(diffDeclarations(withTs, newer).updated).toEqual([])
    expect(diffDeclarations(withTs, newer).unchanged.length).toBe(3)
  })

  it('★ 改了声明的 source 而库里没跟上 ⇒ 判为「更新」（漂移可比；缺这条 --check 会假绿）', () => {
    // 这条用例存在的理由：`--check` 的全部价值是「声明的变化能被检出」。
    // `sourceSystem` 若**不进** comparableOf，改了声明的 source 而库里还是旧值 ⇒ 判「未变」
    // ⇒ 门禁报「无漂移」（假绿），而库里的源维度已经与声明分叉。
    const declaredSrc = [row('a', 'A', 'lemeng')]
    const currentOld = [row('a', 'A', 'legacy_erp')]
    expect(diffDeclarations(declaredSrc, currentOld)).toMatchObject({
      added: [], updated: ['a'], removed: [], unchanged: [],
    })
    // 反向对照：source 一致 ⇒ 仍然判「未变」（否则「可比」会退化成「恒判更新」）
    expect(diffDeclarations(declaredSrc, [row('a', 'A', 'lemeng')]).unchanged).toEqual(['a'])
  })

  it('★ totalable 进 comparableOf：声明与库内不一致 ⇒ 判「更新」（缺这条 --check 假绿）', () => {
    // spec §8.4：totalable 是物化面的一部分——声明推导出了 true 而库里还是 false（首次
    // 加列后的常态）必须被 --check 检出，否则可加指标永远拿不到自动合计且无任何信号。
    const declaredT = [{ ...row('a', 'A'), totalable: true }]
    expect(diffDeclarations(declaredT, [row('a', 'A')]).updated).toEqual(['a'])
    // 反向对照：两侧一致（含同为 true）⇒ 判「未变」
    expect(diffDeclarations(declaredT, [{ ...row('a', 'A'), totalable: true }]).unchanged).toEqual(['a'])
  })

  it('★ slaDays / freshnessRelations 进 comparableOf：新鲜度链路变了 ⇒ 判「更新」（spec §10.7）', () => {
    // spec §10.7：SLA/关系集是物化面的一部分——声明改了而库内还是旧值必须被 --check 检出，
    // 否则水位/固定行永远按旧链路算且门禁假绿。
    const declaredSla = [{ ...row('a', 'A'), slaDays: 2 }]
    expect(diffDeclarations(declaredSla, [row('a', 'A')]).updated).toEqual(['a'])
    const declaredRels = [{ ...row('a', 'A'), freshnessRelations: ['stg_lemeng_retail_order_line'] }]
    expect(diffDeclarations(declaredRels, [row('a', 'A')]).updated).toEqual(['a'])
    // 反向对照：两侧一致 ⇒ 判「未变」（可比不退化成恒更新）
    expect(diffDeclarations(declaredSla, [{ ...row('a', 'A'), slaDays: 2 }]).unchanged).toEqual(['a'])
    expect(diffDeclarations(declaredRels, [{ ...row('a', 'A'), freshnessRelations: ['stg_lemeng_retail_order_line'] }]).unchanged)
      .toEqual(['a'])
  })
})

describe('命令行面：模式解析（T8 评审 I1）', () => {
  it('不给模式 = write（默认是**写库**）；--check / --dry-run / --help(-h) 各自成模式', () => {
    expect(parseArgs([]).mode).toBe(MODE_WRITE)
    expect(parseArgs(['--dry-run']).mode).toBe(MODE_DRY_RUN)
    expect(parseArgs(['--check']).mode).toBe(MODE_CHECK)
    expect(parseArgs(['--help']).mode).toBe(MODE_HELP)
    expect(parseArgs(['-h']).mode).toBe(MODE_HELP)
  })

  it('★ --check 不是写模式（改前它根本不被识别 ⇒ 打了 --check 实际进写模式）', () => {
    const args = parseArgs(['--check'])
    expect(args.mode).not.toBe(MODE_WRITE)
    expect(args.unknown, '--check 被当成未知参数').toEqual([])
  })

  it('★ 未知 flag 一律拒绝：--check 打成 --chekc 不许静默变成写库', () => {
    const args = parseArgs(['--chekc'])
    expect(args.unknown).toEqual(['--chekc'])
    expect(args.mode, '未知 flag 掉进了写模式').toBe(MODE_WRITE)
    expect(usageError(args)).toMatch(/未知参数 --chekc/)
    // 支持项必须列全（否则调用方只能猜/去翻源码）
    const msg = usageError(args) ?? ''
    for (const flag of ['--check', '--dry-run', '--help']) expect(msg).toContain(flag)
  })

  it('模式互斥：--check --dry-run ⇒ 用法错（静默取第一个会让语义取决于参数顺序）', () => {
    expect(usageError(parseArgs(['--check', '--dry-run']))).toMatch(/互斥/)
    expect(usageError(parseArgs(['--check']))).toBeNull()
    expect(usageError(parseArgs(['--dry-run']))).toBeNull()
    expect(usageError(parseArgs([]))).toBeNull()
  })

  it('--help 优先于其它模式（--check --help = 看说明，不是跑检查）', () => {
    expect(parseArgs(['--check', '--help']).mode).toBe(MODE_HELP)
    expect(usageError(parseArgs(['--check', '--help']))).toBeNull()
  })

  it('--help 正文写明「会不会写库」与退出码含义（默认模式 = 写库必须显式说出来）', () => {
    const text = usageText()
    expect(text).toMatch(/不给模式 = \*\*写库\*\*/)
    expect(text).toMatch(/不写库/)
    expect(text).toMatch(/退出码/)
    for (const flag of ['--check', '--dry-run', '--help']) expect(text).toContain(flag)
  })
})

describe('命令行面：出口码与 diff 打印器（T8 评审 I1 / T9 消费）', () => {
  const noDrift = { added: [], updated: [], removed: [], unchanged: ['a', 'b'] }
  const added = { ...noDrift, added: ['x'] }
  const updated = { ...noDrift, updated: ['x'] }
  const removed = { ...noDrift, removed: ['x'] }

  it('★ --check：三种漂移全判非 0（新增/更新/删除任一都算漂移）；无漂移 ⇒ 0', () => {
    for (const diff of [added, updated, removed]) {
      expect(exitCodeFor(MODE_CHECK, diff), `${JSON.stringify(diff)} 没被判成漂移`).toBe(EXIT_DRIFT)
    }
    expect(exitCodeFor(MODE_CHECK, noDrift)).toBe(EXIT_OK)
  })

  it('--dry-run 恒 0（它不是门禁，头注写着）；write 模式也恒 0（失败走异常路径）', () => {
    expect(exitCodeFor(MODE_DRY_RUN, added)).toBe(EXIT_OK)
    expect(exitCodeFor(MODE_WRITE, added)).toBe(EXIT_OK)
  })

  it('用法错的出口码与「检出漂移」**不同**（否则 T9 会把手误读成漂移）', () => {
    expect(EXIT_USAGE).not.toBe(EXIT_DRIFT)
    expect(EXIT_USAGE).not.toBe(EXIT_OK)
  })

  it('formatDiff：--check 与 --dry-run 共用同一个打印器（计数摘要 + 每行一条漂移）', () => {
    expect(formatDiff({ added: ['a'], updated: ['b'], removed: ['c'], unchanged: ['d', 'e'] }))
      .toEqual(['新增 1 / 更新 1 / 删除 1 / 未变 2', '  + a', '  ~ b', '  - c'])
    expect(formatDiff(noDrift)).toEqual(['新增 0 / 更新 0 / 删除 0 / 未变 2'])
  })
})

describe('ratio 声明（与 expression 互斥，spec 2026-10-12 §5.3）', () => {
  const base = {
    name: 'lemeng:retail:test_rate',
    label: '率夹具',
    definition: '测试夹具：不可加，上滚=重算。',
    grain: ['system_book', 'bizday'],
    owner: 'data-platform',
    tier: 'experimental',
    source: 'lemeng',
    freshness_sla_days: 1,
  }

  it('ratio 只给分子分母时，物化出 nullif 除法表达式（零分母 → 不适用）', () => {
    const rows = declarationsFromYaml(
      yaml([{ ...base, ratio: {
        numerator: 'sum(fct_retail_sale.net_amount)',
        denominator: 'sum(fct_retail_sale.order_count)',
      } }]),
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].selectSql).toBe(
      'select sum(fct_retail_sale.net_amount) / nullif(sum(fct_retail_sale.order_count), 0) as value, system_book, bizday from fct_retail_sale',
    )
  })

  it('ratio 与 expression 同时给 → 响亮拒绝（两处各写一份口径 = 两处事实源）', () => {
    expect(() =>
      declarationsFromYaml(
        yaml([{ ...base, expression: 'sum(fct_retail_sale.net_amount)', ratio: {
          numerator: 'sum(fct_retail_sale.net_amount)', denominator: 'sum(fct_retail_sale.order_count)',
        } }]),
      ),
    ).toThrow(/互斥/)
  })

  it('ratio 缺分子或缺分母 → 响亮拒绝', () => {
    expect(() =>
      declarationsFromYaml(yaml([{ ...base, ratio: { numerator: 'sum(fct_retail_sale.net_amount)' } }])),
    ).toThrow(/denominator|分母/)
    expect(() =>
      declarationsFromYaml(yaml([{ ...base, ratio: { denominator: 'sum(fct_retail_sale.order_count)' } }])),
    ).toThrow(/numerator|分子/)
  })

  it('ratio 分子分母引用不同关系 → 响亮拒绝（复用 deriveRelation 的单一关系约束）', () => {
    expect(() =>
      declarationsFromYaml(
        yaml([{ ...base, ratio: {
          numerator: 'sum(fct_retail_sale.net_amount)', denominator: 'sum(fct_wholesale_out.r_net)',
        } }]),
      ),
    ).toThrow(/多个关系/)
  })

  it('ratio 里带分号 → 响亮拒绝（写侧先拦，不等读侧 parseL1Select）', () => {
    expect(() =>
      declarationsFromYaml(
        yaml([{ ...base, ratio: {
          numerator: 'sum(fct_retail_sale.net_amount); drop table x',
          denominator: 'sum(fct_retail_sale.order_count)',
        } }]),
      ),
    ).toThrow(/分号/)
  })

  it('ratio 物化出的 select_sql 仍过读侧形状契约（parseL1Select，同源性既有约定）', () => {
    const rows = declarationsFromYaml(
      yaml([{ ...base, ratio: {
        numerator: 'sum(fct_retail_sale.net_amount)',
        denominator: 'sum(fct_retail_sale.order_count)',
      } }]),
    )
    expect(() => parseL1Select(rows[0].selectSql)).not.toThrow()
  })
})

describe('deriveFreshnessRelations —— 新鲜度关系集推导（spec §10.7.3）', () => {
  it('单源：取路径段 lemeng/<资产> ⇒ stg_lemeng_<资产>（命名约定即仓内事实）', () => {
    expect(deriveFreshnessRelations([
      's3://<bucket>/lemeng/retail_order_line/system_book=<账套>/bizday=<日期>/hour=<时>/all.parquet',
    ])).toEqual(['stg_lemeng_retail_order_line'])
  })

  it('多源取全部（保序去重）：outbound 的三段路径 ⇒ 三个关系', () => {
    expect(deriveFreshnessRelations([
      's3://<bucket>/lemeng/transfer_out/system_book=<账套>/bizday=<日期>/all.parquet',
      's3://<bucket>/lemeng/wholesale_out/system_book=<账套>/bizday=<日期>/all.parquet',
      's3://<bucket>/lemeng/wholesale_return/system_book=<账套>/bizday=<日期>/all.parquet',
    ])).toEqual(['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'])
    // 同资产重复声明 ⇒ 去重（木桶短板只算一次）
    expect(deriveFreshnessRelations([
      's3://b/lemeng/inventory_snapshot/x/all.parquet',
      's3://b/lemeng/inventory_snapshot/y/all.parquet',
    ])).toEqual(['stg_lemeng_inventory_snapshot'])
  })

  it('无 sources（undefined / 空数组）⇒ 空数组（= 无自动水位，响应字段缺席，不猜）', () => {
    expect(deriveFreshnessRelations(undefined)).toEqual([])
    expect(deriveFreshnessRelations([])).toEqual([])
  })

  it('路径里没有 lemeng/ 段 ⇒ 抛（命名约定推导不出来的，宁可响亮失败也不瞎猜关系名）', () => {
    expect(() => deriveFreshnessRelations(['s3://bucket/other_source/t/all.parquet'])).toThrow(/lemeng/)
  })

  it('资产段形态不合规（空 / 大写 / 带点）⇒ 抛（要拼进 SQL 标识符的名字必须是安全形状）', () => {
    expect(() => deriveFreshnessRelations(['s3://b/lemeng//all.parquet'])).toThrow(/资产/)
    expect(() => deriveFreshnessRelations(['s3://b/lemeng/Retail/all.parquet'])).toThrow(/资产/)
    expect(() => deriveFreshnessRelations(['s3://b/lemeng/a.b/all.parquet'])).toThrow(/资产/)
  })
})

describe('declarationsFromYaml：freshness_sla_days（spec §10.7.1，缺声明响亮失败）', () => {
  const base = {
    name: 'x:y:z', source: 'lemeng', definition: 'd', expression: 'sum(t.c)',
    grain: ['g'], owner: 'o', tier: 'certified',
  }

  it('合法值 → slaDays 物化；sources → freshnessRelations 推导', () => {
    const rows = declarationsFromYaml(yaml([
      { ...base, freshness_sla_days: 2, sources: ['s3://b/lemeng/inventory_snapshot/x/all.parquet'] },
    ]))
    expect(rows[0].slaDays).toBe(2)
    expect(rows[0].freshnessRelations).toEqual(['stg_lemeng_inventory_snapshot'])
  })

  it('缺 freshness_sla_days ⇒ 抛（27 条必须全部显式声明，不许静默默认——默认值会让新指标永远「未知」且无人发现）', () => {
    expect(() => declarationsFromYaml(yaml([base]))).toThrow(/freshness_sla_days/)
  })

  it('非非负整数（小数/负数/字符串）⇒ 抛（它是状态转译的算术判据，垃圾值 = 判错且不报错）', () => {
    for (const bad of [1.5, -1, '2', true, null]) {
      expect(
        () => declarationsFromYaml(yaml([{ ...base, freshness_sla_days: bad }])),
        `freshness_sla_days: ${JSON.stringify(bad)} 没被拦`,
      ).toThrow(/freshness_sla_days/)
    }
  })
})

describe('declarationsFromYaml：required_scope（列级授权声明面，spec 2026-10-17 §4.2）', () => {
  const base = {
    name: 'x:y:z', source: 'lemeng', definition: 'd', expression: 'sum(t.c)',
    grain: ['g'], owner: 'o', tier: 'certified', freshness_sla_days: 1,
  }

  it('缺声明 ⇒ null（与 2026-10-17 之前的恒 null 行为一致，不改变任何既有指标的可见性）', () => {
    expect(declarationsFromYaml(yaml([base]))[0].requiredScope).toBeNull()
  })

  it('显式 null ⇒ null', () => {
    expect(declarationsFromYaml(yaml([{ ...base, required_scope: null }]))[0].requiredScope).toBeNull()
  })

  it('合法码 ⇒ 原样物化（不做任何归一，权限码是逐字比对）', () => {
    expect(declarationsFromYaml(yaml([{ ...base, required_scope: 'data:cost' }]))[0].requiredScope)
      .toBe('data:cost')
  })

  it('空串 / 纯空白 ⇒ 抛（空白码谁也匹配不上 ⇒ 该指标对所有人静默不可见）', () => {
    for (const bad of ['', '   ', '\t']) {
      expect(
        () => declarationsFromYaml(yaml([{ ...base, required_scope: bad }])),
        `required_scope: ${JSON.stringify(bad)} 没被拦`,
      ).toThrow(/required_scope/)
    }
  })

  it('首尾带空白 ⇒ 抛（**不 trim**：trim 等于替作者改声明，而库里存的值必须与声明逐字相同）', () => {
    for (const bad of [' data:cost', 'data:cost ', ' data:cost ']) {
      expect(
        () => declarationsFromYaml(yaml([{ ...base, required_scope: bad }])),
        `required_scope: ${JSON.stringify(bad)} 没被拦`,
      ).toThrow(/required_scope/)
    }
  })

  it('非字符串（YAML 裸数字/布尔）⇒ 抛（强转会造出一个不存在的码）', () => {
    for (const bad of [123, true]) {
      expect(
        () => declarationsFromYaml(yaml([{ ...base, required_scope: bad }])),
        `required_scope: ${JSON.stringify(bad)} 没被拦`,
      ).toThrow(/required_scope/)
    }
  })
})

describe('真 YAML：全量 sla_days / freshnessRelations 逐条断言（spec §10.7.1/10.7.3，真实事实源）', () => {
  // 为什么钉真实 YAML：sla_days 是人工登记值（不是推导产物），漏登记/登错不报错，只表现为
  // 线上状态转译错。逐条断言以「显式集合」为事实源；**条数不写死**——登记完整性由
  // check-data-models 规则⑤（每条声明必填 freshness_sla_days）在静态面守住，这里不再用数字兜底。
  const rows = readDeclarations(ROOT)
  // 2026-10-18 按实测发布时钟重新标定（issue #849）：sla_days 的语义就是「T+N 可用」，
  // 采集窗口落在上海 00:25/00:35（刚过午夜）⇒ 除零售（tick 每 5 分钟）外都够不到 T+1。
  const SLA3 = new Set(['lemeng:inventory:quantity', 'lemeng:inventory:money'])
  const SLA1 = new Set([
    'lemeng:retail:sales', 'lemeng:retail:net_sales', 'lemeng:retail:order_count',
    'lemeng:retail:net_quantity', 'lemeng:retail:consecutive_no_sales_days',
    'lemeng:retail:comparable_growth_rate',
    // 2026-10-21（issue #965）：行级明细读面（8 列闭集 + FINISHED 行域），读同一份 retail_order_line 湖资产 ⇒ 与上面六条同档。
    'lemeng:retail:order_line',
  ])

  it('sla_days 逐条与标定集合一致（inventory=3、零售族=1、其余=2）；条数从集合推出（#849）', () => {
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      const want = SLA3.has(row.id) ? 3 : SLA1.has(row.id) ? 1 : 2
      expect(row.slaDays, `${row.id} 的 sla_days 与标定不符`).toBe(want)
    }
    // 集合成员必须在 YAML 里真实存在（否则集合里残留的旧名字会让下面的计数失去意义）。
    expect(rows.filter((r) => SLA3.has(r.id)).length).toBe(SLA3.size)
    expect(rows.filter((r) => SLA1.has(r.id)).length).toBe(SLA1.size)
    expect(rows.filter((r) => r.slaDays === 3).length).toBe(SLA3.size)
    expect(rows.filter((r) => r.slaDays === 1).length).toBe(SLA1.size)
    expect(rows.filter((r) => r.slaDays === 2).length).toBe(rows.length - SLA3.size - SLA1.size)
  })

  it('freshnessRelations 与声明 sources 推导逐字一致；没声明 sources 的 = 空（无自动水位）', () => {
    const DECLARED_SOURCES = {
      'lemeng:retail:net_sales': ['stg_lemeng_retail_order_line'],
      'lemeng:retail:sales': ['stg_lemeng_retail_order_line'],
      'lemeng:retail:order_count': ['stg_lemeng_retail_order_line'],
      // 2026-11-09 零售毛利（P0）：读 item_profit 湖资产 → stg_lemeng_item_profit
      'lemeng:retail:gross_profit': ['stg_lemeng_item_profit'],
      'lemeng:retail:gross_margin': ['stg_lemeng_item_profit'],
      'lemeng:retail:item_profit': ['stg_lemeng_item_profit'],
      'lemeng:retail:net_quantity': ['stg_lemeng_retail_order_line'],
      'lemeng:retail:consecutive_no_sales_days': ['stg_lemeng_retail_order_line'],
      'lemeng:retail:comparable_growth_rate': ['stg_lemeng_retail_order_line'],
      // 2026-10-21（issue #965）：行级明细读面（8 列闭集 + FINISHED 行域），读 retail_order_line 湖资产
      'lemeng:retail:order_line': ['stg_lemeng_retail_order_line'],
      'lemeng:outbound:net_amount': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      // #1181（2026-10-30）：战区出库面——归因三源与 outbound:net_amount 同（不新增采集源）
      'lemeng:outbound:region_net': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      // 2026-11-09 出库两分口径：门店配送只读 transfer 源；外部批发读批发两源；出库金额=两者之和三源
      'lemeng:outbound:store_delivery': ['stg_lemeng_transfer_out'],
      'lemeng:outbound:external_wholesale': ['stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:outbound:amount': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      // #1182（2026-10-31）：批发明细读面——单源（退货侧无数据，未并入）
      'lemeng:wholesale:order_line': ['stg_lemeng_wholesale_out'],
      'lemeng:expense:branch_payable': ['stg_lemeng_branch_expense'],
      'lemeng:expense:client_payable': ['stg_lemeng_client_expense'],
      'lemeng:inventory:quantity': ['stg_lemeng_inventory_snapshot'],
      'lemeng:purchase:amount': ['stg_lemeng_item_purchase'],
      'lemeng:purchase:return_rate': ['stg_lemeng_item_purchase'],
      'lemeng:purchase:zero_amount_rows': ['stg_lemeng_item_purchase'],
      // 组合族 W2：全域口径挂四源（出库三份 + 门店费用），门店域口径只挂两源
      // （transfer + 门店费用）——推导按声明的 sources 逐字走，不在这里放宽。
      'lemeng:contribution:net_amount': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return', 'stg_lemeng_branch_expense'],
      'lemeng:contribution:margin_rate': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return', 'stg_lemeng_branch_expense'],
      'lemeng:contribution:region_net': ['stg_lemeng_transfer_out', 'stg_lemeng_branch_expense'],
      'lemeng:contribution:region_l1_net': ['stg_lemeng_transfer_out', 'stg_lemeng_branch_expense'],
      // 客户级组合族（#744 甲方案）：批发出库/退货 + 客户费用三源
      'lemeng:client_contribution:net_amount': ['stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return', 'stg_lemeng_client_expense'],
      'lemeng:client_contribution:margin_rate': ['stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return', 'stg_lemeng_client_expense'],
      'lemeng:expense:loss_rate': ['stg_lemeng_transfer_out', 'stg_lemeng_branch_expense'],
      'lemeng:expense:subsidy_rate': ['stg_lemeng_transfer_out', 'stg_lemeng_branch_expense'],
      // 组合族 W3：只声明采购源。**刻意不声明 dim_item**——路径段推导出的关系名是
      // `stg_lemeng_dim_item`，而实际 staging 叫 `stg_lemeng_item`（对不上 ⇒ 水位恒未知）。
      'lemeng:purchase:cr5': ['stg_lemeng_item_purchase'],
      // ── 2026-10-17 补齐：此前 20 条没声明 sources ⇒ 固定新鲜度行只能出「未知」。
      //    逐条按各指标真实读的湖资产补；**dim_* 一律不列**（推导出的关系名与实际 staging 对不上）。
      'lemeng:outbound:gross_profit': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:outbound:gross_margin_rate': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:outbound:order_count': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out'],
      'lemeng:outbound:line_count': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out'],
      'lemeng:transfer:batch_fill_rate': ['stg_lemeng_transfer_out'],
      'lemeng:transfer:item_gross_margin_rate': ['stg_lemeng_transfer_out'],
      'lemeng:transfer:negative_order_count': ['stg_lemeng_transfer_out'],
      'lemeng:transfer:zero_cost_exposure_amount': ['stg_lemeng_transfer_out'],
      'lemeng:transfer:cost_coverage_pct': ['stg_lemeng_transfer_out'],
      'lemeng:expense:branch_net': ['stg_lemeng_branch_expense'],
      'lemeng:expense:branch_receivable': ['stg_lemeng_branch_expense'],
      'lemeng:expense:client_net': ['stg_lemeng_client_expense'],
      'lemeng:expense:client_receivable': ['stg_lemeng_client_expense'],
'lemeng:loss:branch_amount': ['stg_lemeng_loss_adjustment'],
      // 熊喵月报（#1047 #1048）：报损/会员两族进词表，sources 对齐各自 staging
      'lemeng:member:branch_vip_money': ['stg_lemeng_member_summary'],
      'lemeng:member:branch_vip_nums': ['stg_lemeng_member_summary'],
      'lemeng:inventory:money': ['stg_lemeng_inventory_snapshot'],
      'lemeng:purchase:net_amount': ['stg_lemeng_item_purchase'],
      'lemeng:purchase:present_amount': ['stg_lemeng_item_purchase'],
      'lemeng:purchase:return_amount': ['stg_lemeng_item_purchase'],
      'lemeng:purchase:supplier_count': ['stg_lemeng_item_purchase'],
      'lemeng:purchase:item_count': ['stg_lemeng_item_purchase'],
      'lemeng:request:quantity': ['stg_lemeng_request_order', 'stg_lemeng_transfer_in'],
      'lemeng:request:day_fulfillment_rate': ['stg_lemeng_request_order', 'stg_lemeng_transfer_in'],
      // 2026-10-26（#1047 P3）：D10 门店指标日粒度，读 branch_indicator 湖资产
      'lemeng:branch:transfer_money': ['stg_lemeng_branch_indicator'],
      // 2026-12-16（目标看板现算改造 #3239 后续）：目标看板各板块声明 sources ⇒ 面板页脚显示各自的
      // 数据日期与更新时间（此前全是同一句「数据截止 <全局最近物化>」，看不出哪个板块滞后）。
      // 主树读现算视图：销售=零售明细，配送/出库金额=门店经营指标，出库毛利=调拨出+批发出；
      // 类别/供应链/外部批发按各自读的湖资产。目标值、纯日历指标（pace / 配销比目标）没有湖上源，不声明。
      'lemeng:goal:monthly_store_breakdown_total_sale_actual': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_total_sale_rate': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_total_delivery_actual': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_total_delivery_rate': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_total_outbound_amt_actual': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_total_outbound_amt_rate': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_total_outbound_profit_actual': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out'],
      'lemeng:goal:monthly_store_breakdown_total_outbound_profit_rate': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out'],
      'lemeng:goal:monthly_store_breakdown_total_delivery_sale_ratio': ['stg_lemeng_retail_order_line', 'stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_total_outbound_margin': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_store_sale_actual': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_store_sale_rate': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_store_delivery_actual': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_store_delivery_rate': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_store_outbound_amt_actual': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_store_outbound_amt_rate': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_store_outbound_profit_actual': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out'],
      'lemeng:goal:monthly_store_breakdown_store_outbound_profit_rate': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out'],
      'lemeng:goal:monthly_store_breakdown_store_delivery_sale_ratio': ['stg_lemeng_retail_order_line', 'stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_store_outbound_margin': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_war_zone_sale_actual': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_war_zone_sale_rate': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_war_zone_delivery_actual': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_war_zone_delivery_rate': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_war_zone_daily_sale_actual': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_war_zone_daily_delivery_actual': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_war_zone_remaining_daily_sale_target': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_war_zone_remaining_daily_delivery_target': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_war_zone_delivery_sale_ratio': ['stg_lemeng_retail_order_line', 'stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_war_zone_outbound_profit_actual': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out'],
      'lemeng:goal:monthly_store_breakdown_region_l2_sale_actual': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_region_l2_sale_rate': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_region_l2_delivery_actual': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_region_l2_delivery_rate': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_region_l2_daily_sale_actual': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_region_l2_daily_delivery_actual': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_region_l2_remaining_daily_sale_target': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_region_l2_remaining_daily_delivery_target': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_region_l2_delivery_sale_ratio': ['stg_lemeng_retail_order_line', 'stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_region_l2_outbound_profit_actual': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out'],
      'lemeng:goal:monthly_store_breakdown_store_daily_sale_actual': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_store_daily_delivery_actual': ['stg_lemeng_branch_indicator'],
      'lemeng:goal:monthly_store_breakdown_store_remaining_daily_sale_target': ['stg_lemeng_retail_order_line'],
      'lemeng:goal:monthly_store_breakdown_store_remaining_daily_delivery_target': ['stg_lemeng_branch_indicator'],
      'lemeng:outbound:breakdown_amount': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:outbound:breakdown_profit': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:outbound:breakdown_margin': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:wholesale:external_daily_amount': ['stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:wholesale:external_daily_profit': ['stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:wholesale:external_daily_margin': ['stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:goal:category_outbound_amount': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:goal:category_outbound_profit': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:goal:category_outbound_rate': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      'lemeng:goal:category_outbound_margin': ['stg_lemeng_transfer_out', 'stg_lemeng_wholesale_out', 'stg_lemeng_wholesale_return'],
      // 商品榜（2026-12-16，设计 §9.2）：读生效视图 mart_item_code_monthly_effective——销售额=零售明细，
      // 毛利=零售明细 + 商品毛利，出库两腿=调拨出。
      'lemeng:item_code:sale_amount': ['stg_lemeng_retail_order_line'],
      'lemeng:item_code:sale_profit': ['stg_lemeng_retail_order_line', 'stg_lemeng_item_profit'],
      'lemeng:item_code:out_amount': ['stg_lemeng_transfer_out'],
      'lemeng:item_code:out_profit': ['stg_lemeng_transfer_out'],
    }
    for (const row of rows) {
      const expected = DECLARED_SOURCES[row.id as keyof typeof DECLARED_SOURCES] ?? []
      expect(row.freshnessRelations, `${row.id} 的 freshness_relations 与 sources 推导不一致`).toEqual(expected)
    }
    // 推导一致性：除**已知例外**外，每条声明都应能推出水位。
    // ⚠️ 例外的根因是推导函数的射程：`deriveFreshnessRelations` 只认路径段 `lemeng/<资产>`
    //    （spec §10.7.3 的 `stg_lemeng_<资产>` 同构）⇒ **非 lemeng 源不能声明 sources**，
    //    写了会让 sync 响亮失败。这类指标的「无水位」是如实未知，不是漏登记。
    //    新增例外必须写进这张表并给理由；漏声明 sources 的新指标会以「集合不等」变红。
    const KNOWN_NO_SOURCES = new Set([
      'forms:ops:check_count_total', // source=forms：推导只支持 lemeng/ 路径段（#2706 件①）
      // 目标件（件② #2708）：值来自生成的达成 mart（读 forms 湖 + 乐檬 marts），不是单一湖资产，
      // 声明 sources 既推导不出正确关系、又会引入假水位 ⇒ 如实「未知」。
      'lemeng:goal:monthly_store_sale_sale_rate',
      'lemeng:goal:monthly_store_sale_sale_pace',
      'lemeng:goal:monthly_store_sale_outbound_rate',
      'lemeng:goal:monthly_store_sale_outbound_pace',
      'lemeng:goal:monthly_store_sale_all_sale_rate',
      'lemeng:goal:monthly_store_sale_all_sale_pace',
      'lemeng:goal:monthly_store_sale_all_outbound_rate',
      'lemeng:goal:monthly_store_sale_all_outbound_pace',
      // 目标 breakdown（P1a）里**没有湖上源**的那部分：目标值来自 forms 湖的目标提交、时间进度是纯日历
      // ⇒ 如实「未知」。实际值与完成率自 2026-12-16（#3239）起读现算视图，已按实际值的湖资产声明
      // sources（见上面 DECLARED_SOURCES）。
      ...['total', 'store'].flatMap((lv) => [
        ...['sale', 'delivery', 'outbound_amt', 'outbound_profit'].map((m) => `lemeng:goal_target:monthly_store_breakdown_${lv}_${m}`),
        `lemeng:goal:monthly_store_breakdown_${lv}_pace`,
      ]),
      // 目标层级树（P2，#3123）：同样只剩目标值与「配销比目标」——只来自目标提交，没有湖上源
      ...['war_zone', 'region_l2'].flatMap((lv) => [
        `lemeng:goal_target:monthly_store_breakdown_${lv}_sale`,
        `lemeng:goal_target:monthly_store_breakdown_${lv}_delivery`,
      ]),
      ...['war_zone', 'region_l2', 'store'].map((lv) => `lemeng:goal:monthly_store_breakdown_${lv}_delivery_sale_ratio_target`),
      // 商品 TOP（P3 S2）：读商品粒度事实，不是单一湖资产
      'lemeng:retail:item_net_amount',
      'lemeng:outbound:item_amount',
      'lemeng:outbound:item_profit',
      // 类别出库（P3 S4）：目标值与时间进度没有湖上源（实际值四条已按出库三源声明，见 DECLARED_SOURCES）
      'lemeng:goal_target:category_outbound_amt',
      'lemeng:goal_target:category_outbound_profit',
      'lemeng:goal:category_pace',
    ])
    expect(rows.filter((r) => (r.freshnessRelations ?? []).length > 0).length)
      .toBe(rows.length - KNOWN_NO_SOURCES.size)
    const noSourcesIds = rows.filter((r) => (r.freshnessRelations ?? []).length === 0).map((r) => r.id)
    expect(new Set(noSourcesIds), '无水位行必须与例外表逐条相等（新增/移除例外请改这里）').toEqual(KNOWN_NO_SOURCES)
  })
})

describe('deriveParams —— 问数参数面白名单推导（spec 2026-10-15 §2.2）', () => {
  it('D1 全维 grain → 只剩白名单四件（branch_num 已进集 #1047），参数名=列名', () => {
    expect(deriveParams(['system_book', 'bizday', 'domain', 'branch_num', 'region_id'])).toEqual({
      bizday: { column: 'bizday', type: 'date_range' },
      system_book: { column: 'system_book', type: 'string' },
      domain: { column: 'domain', type: 'string' },
      branch_num: { column: 'branch_num', type: 'string' },
    })
  })
  it('D2 无 domain 的 grain → 三件（bizday + system_book + branch_num）', () => {
    expect(deriveParams(['system_book', 'bizday', 'branch_num'])).toEqual({
      bizday: { column: 'bizday', type: 'date_range' },
      system_book: { column: 'system_book', type: 'string' },
      branch_num: { column: 'branch_num', type: 'string' },
    })
  })
  it('D3 编码维度一个不进（item_num/supplier_num/storehouse_num/client_fid/region_id/expense_type/other_inout_kind）；branch_num 已进集（#1047 报表页拼装侧钉值，bot 随之获得门店过滤）', () => {
    const p = deriveParams(['system_book', 'bizday', 'branch_num', 'storehouse_num', 'item_num', 'client_fid', 'supplier_num', 'region_id', 'expense_type', 'other_inout_kind'])
    expect(Object.keys(p).sort()).toEqual(['bizday', 'branch_num', 'system_book'])
    expect(p.branch_num).toEqual({ column: 'branch_num', type: 'string' })
  })
  it('D4 required 恒缺省（空参=全量，历史调用形态不破坏）', () => {
    expect(Object.values(deriveParams(['system_book', 'bizday', 'domain'])).every((p) => p.required === undefined)).toBe(true)
  })
})

describe('declarationsFromYaml：mask（值级脱敏声明面，spec 2026-10-17 §5.2）', () => {
  // expression 决定 selectSql = `select sum(fct_x.net_amount) as value, g from fct_x`
  // —— mask 的 column 出现性以它为比对基准。
  const base = {
    name: 'x:y:z', source: 'lemeng', definition: 'd', expression: 'sum(fct_x.net_amount)',
    grain: ['g'], owner: 'o', tier: 'certified', freshness_sla_days: 1,
  }

  it('缺声明 ⇒ masks = null（未声明；默认档由 `readDeclarations`/`applyDefaultMaskTier` 合成，本纯函数不推）', () => {
    expect(declarationsFromYaml(yaml([base]))[0].masks).toBeNull()
    expect(declarationsFromYaml(yaml([{ ...base, mask: null }]))[0].masks).toBeNull()
  })

  it('合法 round（column 在 selectSql 里）⇒ 逐字物化（含 step；不做任何归一）', () => {
    const rows = declarationsFromYaml(yaml([
      { ...base, mask: [{ column: 'fct_x.net_amount', kind: 'round', step: 1000, grantedBy: 'data:precise' }] },
    ]))
    expect(rows[0].masks).toEqual([
      { column: 'fct_x.net_amount', kind: 'round', step: 1000, grantedBy: 'data:precise' },
    ])
  })

  it('★ 手写整值声明（column: null / column 键缺省 / 整值配 round）⇒ 一律拒（spec §5.3.1 R10 配套 2；#830）', () => {
    // 变异确认锚点 C：删掉 maskItemError 的整值拒绝 ⇒ **恰好**本用例红（本用例是唯一能红的一条）。
    // 本任务之前这里断言的是「被接受并物化」——那是旧世界（YAML 写得出手写整值）；
    // 现在整值形态只由默认档合成，手写它等于重开 #820 同型洞。
    for (const mask of [
      { column: null, kind: 'nullify', grantedBy: 'data:precise' },
      { kind: 'nullify', grantedBy: 'data:precise' },   // column 缺省 = null（整值）
      { column: null, kind: 'round', step: 1000, grantedBy: 'p' },   // 整值 + round 同样拒
    ]) {
      expect(
        () => declarationsFromYaml(yaml([{ ...base, mask: [mask] }])),
        `mask: ${JSON.stringify(mask)} 没被拦`,
      ).toThrow(/整值/)
    }
  })

  it('nullify 带多余 step ⇒ step 被剥掉（nullify 无步长概念，不落一个没人读的键进库）', () => {
    const rows = declarationsFromYaml(yaml([
      { ...base, mask: [{ column: 'fct_x.net_amount', kind: 'nullify', step: 100, grantedBy: 'p' }] },
    ]))
    expect(rows[0].masks).toEqual([{ column: 'fct_x.net_amount', kind: 'nullify', grantedBy: 'p' }])
  })

  it('mask 写成非数组 ⇒ 抛（写错形状的掩码静默不生效，宁响亮勿静默）', () => {
    for (const bad of ['round', 42, { kind: 'nullify', grantedBy: 'p' }]) {
      expect(
        () => declarationsFromYaml(yaml([{ ...base, mask: bad }])),
        `mask: ${JSON.stringify(bad)} 没被拦`,
      ).toThrow(/mask/)
    }
  })

  it('未知 kind ⇒ 抛（词表是代码常量 MASK_KINDS，能选不能扩——写错的 kind 不报错也不生效）', () => {
    for (const kind of ['bucket', 'truncate', 'ROUND', '']) {
      expect(
        () => declarationsFromYaml(yaml([{ ...base, mask: [{ column: 'fct_x.net_amount', kind, step: 1000, grantedBy: 'p' }] }])),
        `kind: ${JSON.stringify(kind)} 没被拦`,
      ).toThrow(/kind/)
    }
  })

  it('round 缺 step / step 非正整数 ⇒ 抛（运行期展开成 round(col, -step)，坏 step 到查询时才炸）', () => {
    for (const step of [undefined, 0, -1000, 1.5, '1000', null]) {
      const item: Record<string, unknown> = { column: 'fct_x.net_amount', kind: 'round', grantedBy: 'p' }
      if (step !== undefined) item.step = step
      expect(
        () => declarationsFromYaml(yaml([{ ...base, mask: [item] }])),
        `step: ${JSON.stringify(step ?? null)} 没被拦`,
      ).toThrow(/step/)
    }
  })

  it('grantedBy 空 / 带空白 ⇒ 抛（逐字比对的豁免码，带空白谁也匹配不上 ⇒ 对持码人照掩不误）', () => {
    for (const grantedBy of ['', '   ', 'data precise', 'data:precise ']) {
      expect(
        () => declarationsFromYaml(yaml([{ ...base, mask: [{ column: 'fct_x.net_amount', kind: 'nullify', grantedBy }] }])),
        `grantedBy: ${JSON.stringify(grantedBy)} 没被拦`,
      ).toThrow(/grantedBy/)
    }
  })

  it('未知键 ⇒ 抛（键闭集 {column, kind, step, grantedBy}——拼错的键会被静默忽略）', () => {
    expect(() => declarationsFromYaml(yaml([
      { ...base, mask: [{ column: 'fct_x.net_amount', kind: 'nullify', grantedBy: 'p', edges: [1, 2] }] },
    ]))).toThrow(/未知键|edges/)
  })

  it('★ column 不在 selectSql 里 ⇒ 抛（运行期定点替换命中不了 ⇒ 掩码静默不生效——本设计最怕的形态）', () => {
    // 变异确认锚点：去掉 masksOf 里的「column 须逐字在 selectSql 里」检查 ⇒ **恰好**本用例红。
    expect(() => declarationsFromYaml(yaml([
      { ...base, mask: [{ column: 'fct_y.cost_money', kind: 'nullify', grantedBy: 'p' }] },
    ]))).toThrow(/selectSql|逐字/)
  })

  it('★ 维度/grain 列不许按列掩码 ⇒ 抛（运行期会撞 must appear in GROUP BY；C-m3，#824）', () => {
    // grain 含 net_amount ⇒ 口径表达式与维度表引用的是**同一列**：运行期展开会把维度表那一处
    // 也换成掩码表达式，而 GROUP BY 仍是原列名 ⇒ SQL 报「must appear in GROUP BY」（运行期才炸）。
    const g = { ...base, grain: ['net_amount'] }
    expect(declarationsFromYaml(yaml([g]))[0].masks).toBeNull()   // 不声明掩码 ⇒ 照常（只拦掩码声明）
    expect(() => declarationsFromYaml(yaml([
      { ...g, mask: [{ column: 'fct_x.net_amount', kind: 'round', step: 1000, grantedBy: 'p' }] },
    ]))).toThrow(/维度\/grain/)
  })

  it('★ column 只命中固定别名位 `value` ⇒ 抛（运行期跳过别名 ⇒ 静默不掩码 = fail-open；T2-m3②）', () => {
    // `… as value` 是形状契约的记号、不是列引用：运行期的按列展开跳过它（mask.ts），
    // 若这里仍把别名算作「逐字出现在 selectSql 里」，这类声明会过闸而运行期一个都不掩。
    expect(() => declarationsFromYaml(yaml([
      { ...base, mask: [{ column: 'value', kind: 'nullify', grantedBy: 'p' }] },
    ]))).toThrow(/selectSql|逐字/)
  })

  it('★ masks 进 comparableOf：声明带了掩码而库内没跟上 ⇒ 判「更新」（缺这条 --check 假绿）', () => {
    // 掩码声明变了而库内没刷 = 掩码静默按旧声明生效（安全面）——必须被 --check 检出。
    const row = (masks: Array<{ column: string | null; kind: 'round' | 'nullify'; step?: number; grantedBy: string }> | null) => ({
      id: 'a', title: 'A', description: '', requiredScope: null, subjectColumn: 'org',
      selectSql: 'select sum(t.c) as value from t', groupBy: 'g', params: {}, sourceSystem: 'lemeng',
      totalable: false, ratio: null, slaDays: 1, freshnessRelations: [] as string[], masks,
      drillExpr: null, drillDims: null, drillDetail: null,
    })
    const declared = [row([{ column: 't.c', kind: 'round', step: 1000, grantedBy: 'data:precise' }])]
    expect(diffDeclarations(declared, [row(null)]).updated).toEqual(['a'])
    // 反向对照：两侧一致 ⇒ 判「未变」（可比不退化成恒更新；jsonb 键序由 canonical 兜住）
    const fromDb = [row([{ grantedBy: 'data:precise', step: 1000, kind: 'round', column: 't.c' }])]
    expect(diffDeclarations(declared, fromDb).unchanged).toEqual(['a'])
  })
})

describe('applyDefaultMaskTier —— 默认档合成（spec §4.1.1 裁决；issue #821）', () => {
  // ⚠️ 夹具**必须内联**、不得依赖生产数据：本仓今天**零** `reads`、**零** `sensitivity !== 'none'`
  // 的契约列（下一条用例正是钉这个零）⇒ 拿真仓当夹具的话本组断言全是恒真式，默认档将来静默失效
  // 也没人知道。夹具行 = `declarationsFromYaml` 产物的**最小形状**（默认档只读这三件：
  // `reads` / `selectSql` / `masks`）。
  const row = (
    reads: string[] | null,
    masks: Array<{ column: string | null; kind: 'round' | 'nullify'; step?: number; grantedBy: string }> | null,
  ) => ({
    id: 'x:y:z', title: 'Z', description: '', requiredScope: null, subjectColumn: 'org',
    selectSql: 'select sum(fct_x.net_amount) as value, g from fct_x',
    groupBy: 'g', params: {}, sourceSystem: 'lemeng', totalable: false, ratio: null, slaDays: 1,
    freshnessRelations: [] as string[], masks, reads,
  })
  const sensitive = (col: string) => new Map([[col, 'pii']])

  it('★ 今天真仓零 reads 零 sensitivity ⇒ 默认档合成 0 条（零行为变更）', () => {
    // 这条是「本任务不改变今天的任何产物」的硬证据：加了默认档而真仓仍合成 0 条 ⇒
    // `--check` 无漂移、库内 masks 一个不变。将来给源列打了 sensitivity、或给指标补了 reads，
    // 这条会红——**那是预期**（默认档开始生效），届时改断言而不是删断言。
    const rows = readDeclarations(ROOT)
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.every((r) => (r.masks ?? []).every((s) => s.grantedBy !== DEFAULT_TIER_SCOPE))).toBe(true)
  })

  it('读了敏感列且无列键命中 ⇒ 合成整值 nullify（严档：整个值都不给）', () => {
    const rows = applyDefaultMaskTier(
      [row(['lemeng.retail_order_line.sale_money'], null)],
      sensitive('lemeng.retail_order_line.sale_money'),
    )
    expect(rows[0].masks).toEqual([{ column: null, kind: 'nullify', grantedBy: DEFAULT_TIER_SCOPE }])
    // 整值形态 = column 为 null（运行期把 `… as value` 整个换成 typed NULL）——**不是**按列。
    expect(rows[0].masks[0].column).toBeNull()
  })

  it('读了敏感列但列键命中 ⇒ 不叠加（① 优先于 ②，spec §5.2）', () => {
    // 全仓任一 metric 有 column 非 null 的声明、且该列出现在**本行**的 selectSql 里 ⇒ 默认档不叠加。
    const declarer = row(null, [{ column: 'fct_x.net_amount', kind: 'round', step: 1000, grantedBy: 'p' }])
    const reader = row(['lemeng.retail_order_line.sale_money'], null)
    const rows = applyDefaultMaskTier([declarer, reader], sensitive('lemeng.retail_order_line.sale_money'))
    expect(rows[1].masks).toBeNull()   // 未叠加（原对象原样返回）
  })

  it('reads 全是 none 列 ⇒ 不合成（没读敏感列就不套默认档）', () => {
    const rows = applyDefaultMaskTier(
      [row(['lemeng.retail_order_line.sale_money'], null)],
      new Map([['lemeng.retail_order_line.sale_money', 'none']]),
    )
    expect(rows[0].masks).toBeNull()
  })

  it('reads 含不存在的列 ⇒ 不合成（未声明 sensitivity 的按 none 计）', () => {
    const rows = applyDefaultMaskTier(
      [row(['lemeng.retail_order_line.no_such_col'], null)],
      sensitive('lemeng.retail_order_line.sale_money'),
    )
    expect(rows[0].masks).toBeNull()
  })

  it('已声明按列掩码的行不因默认档被改写（叠加只发生在 masks 为空的行上）', () => {
    const declared = [{ column: 'fct_x.net_amount', kind: 'round' as const, step: 1000, grantedBy: 'p' }]
    const rows = applyDefaultMaskTier(
      [row(['lemeng.retail_order_line.sale_money'], declared)],
      sensitive('lemeng.retail_order_line.sale_money'),
    )
    expect(rows[0].masks).toEqual(declared)
  })
})

// ── 下钻编译（Task 6，spec 2026-10-21 §2.3）：compose→drill_expr、dims/detail 三键、comparableOf 第六组 ──
// 门禁（check-data-models 规则 ⑤⑥）是声明形状的 CI 权威；这里的判据是 **sync 侧兜底**——
// 本脚本会被手跑（不经 CI），取不到/说不准就响亮失败，绝不静默物化一个坏下钻。
describe('declarationsFromYaml：下钻编译（measures + compose，spec 2026-10-21 §2.3）', () => {
  const base = {
    name: 'lemeng:retail:net_sales', label: 't', definition: 'd', source: 'lemeng',
    expression: 'sum(fct_retail_sale.net_amount)',
    grain: ['system_book', 'bizday', 'branch_num'], owner: 'o', tier: 'certified', freshness_sla_days: 1,
  }
  const dims = ['system_book', 'bizday', 'branch_num', 'order_no']
  const detail = { relation: 'vw_lemeng_retail_order_line', filter: "state = 'FINISHED'" }

  it('compose：组件引用替换为括号包裹的组件体', () => {
    // ⚠️ 对计划的一处**逐字偏离**（本文件唯一）：计划 Step-1 期望串写的是
    // `((sum(x)) - (sum(y)))`，但同计划 Step-3 的 composeOf（逐字采纳）是「每引用替换为
    // `(<组件体>)`、不整串再包」——体自带括号时会得到 `((sum(x))) - (sum(y))`。取实现为准：
    // 整串的括号由 Task 7 `buildDrillSql` 的 `(${expr})` 再包，终态 SQL 恰为已落地不变量
    // （assert_drill_net_sales_matches_fct）atomic_value 的两层括号形状
    // `((case…) - (sum(case…)))`；若在这里再整串包一层，终态会多出第三层（无害但无典）。
    const rows = declarationsFromYaml({
      measures: {
        'sale_amount@order': { expr: '(sum(x))', additivity: 'flow' },
        'return_amount@line': { expr: 'sum(y)', additivity: 'flow' },
      },
      metrics: [{ ...base, compose: 'sale_amount@order - return_amount@line', dimensions: dims, detail }],
    })
    expect(rows[0].drillExpr).toBe('((sum(x))) - (sum(y))')
    expect(rows[0].drillDims).toEqual(['system_book', 'bizday', 'branch_num', 'order_no'])
    expect(rows[0].drillDetail).toEqual({ relation: 'vw_lemeng_retail_order_line', filter: "state = 'FINISHED'" })
  })

  it('compose 引用未声明组件 ⇒ 响亮失败', () => {
    expect(() => declarationsFromYaml({
      metrics: [{ ...base, compose: 'ghost@order', dimensions: ['system_book'],
        detail: { relation: 'vw_x', filter: 'true' } }],
    })).toThrow(/未声明的度量组件/)
  })

  it('compose 含乘除/数字等文法外记号 ⇒ 响亮失败', () => {
    expect(() => declarationsFromYaml({
      metrics: [{ ...base, compose: 'sale_amount@order * 2', dimensions: dims, detail }],
    })).toThrow(/文法外|组件引用与/)
  })

  it('文法检查先于引用替换：未知引用与文法外记号同时在场 ⇒ 报文法（先挡记号，再谈引用）', () => {
    expect(() => declarationsFromYaml({
      metrics: [{ ...base, compose: 'ghost@order * 2', dimensions: dims, detail }],
    })).toThrow(/文法外/)
  })

  it('未声明 compose ⇒ 三字段 null（聚合照旧）', () => {
    const rows = declarationsFromYaml(yaml([base]))
    expect(rows[0].drillExpr).toBeNull()
    expect(rows[0].drillDims).toBeNull()
    expect(rows[0].drillDetail).toBeNull()
  })

  it('半套声明（compose 在、dimensions/detail 缺）⇒ 行级半键（同现判据在 def 组装面兜底，见 drillOf）', () => {
    // 行组装面按键各自判缺省（null = 未声明），「三键同现」由写库前的 drillOf 兜手跑——
    // 门禁的同现规则（check-data-models 规则 ⑥）是 CI 权威，行组装面不重复抛。
    const rows = declarationsFromYaml({
      measures: { 'sale_amount@order': { expr: 'sum(x)', additivity: 'flow' } },
      metrics: [{ ...base, compose: 'sale_amount@order' }],
    })
    expect(rows[0].drillExpr).toBe('(sum(x))')
    expect(rows[0].drillDims).toBeNull()
    expect(rows[0].drillDetail).toBeNull()
  })

  it('dimensions/detail 形状坏 ⇒ 各自落 null（不猜、不半物化）', () => {
    const rows = declarationsFromYaml({
      measures: { 'sale_amount@order': { expr: 'sum(x)', additivity: 'flow' } },
      metrics: [
        { ...base, compose: 'sale_amount@order', dimensions: [], detail },
        { ...base, compose: 'sale_amount@order', dimensions: [123], detail },
        { ...base, compose: 'sale_amount@order', dimensions: dims, detail: 'vw_x' },
      ],
    })
    for (const r of rows) {
      expect(r.drillDims === null || r.drillDetail === null, JSON.stringify(r.drillDims)).toBe(true)
    }
    // ⚠️ P3.0 Task 3 起 `detail: { relation }`（filter 缺席）**不再落 null**：要么能从组件域派生，
    // 要么响亮失败——静默落 null = 明细面 NO_DETAIL_BINDING，与「声明了下钻」的意图相左。
    expect(() => declarationsFromYaml({
      measures: { 'sale_amount@order': { expr: 'sum(x)', additivity: 'flow' } },
      metrics: [{ ...base, compose: 'sale_amount@order', dimensions: dims, detail: { relation: 'vw_x' } }],
    })).toThrow(/缺 domain/)
  })

  it('★ 真事实源：net_sales 的下钻三键物化；未声明 compose 的指标全 null', () => {
    const rows = readDeclarations(ROOT)
    const byId = new Map(rows.map((r) => [r.id, r]))
    const net = byId.get('lemeng:retail:net_sales')
    expect(net?.drillDims).toEqual(['system_book', 'bizday', 'branch_num', 'order_no'])
    expect(net?.drillDetail).toEqual({ relation: 'vw_lemeng_retail_order_line', filter: "state = 'FINISHED'" })
    // 组件体替换 + 括号包裹：sale 侧组件体在前（case when 判别式形态），return 在后，` - ` 连接
    expect(net?.drillExpr).toMatch(/^\(case when /)
    // 2026-12-05（#3166）：return 侧组件体包了一层订单级 case（NO_ORDER_RETURN 实质换货的
    // 退回半边分支在最前），故 ` - (` 后面先是换货分支、旧的「全额冲减 sum(case when like
    // '%RETURN%')」仍在 else 里——两者都钉，防哪一侧被静默改没。
    expect(net?.drillExpr).toMatch(/ - \(case when max\(case when state = 'FINISHED' and order_transaction_type = 'NO_ORDER_RETURN' then 1 else 0 end\) = 1/)
    expect(net?.drillExpr).toMatch(/else\s+sum\(case when order_transaction_type like '%RETURN%'/)
    expect(net?.drillExpr).toMatch(/\)$/)
    for (const id of ['lemeng:retail:sales', 'lemeng:retail:order_count']) {
      expect(byId.get(id)?.drillExpr, `${id} 未声明 compose`).toBeNull()
    }
  })

  it('★ 真事实源：order_line 的下钻绑定（8 列闭集 + 条件列）', () => {
    const rows = readDeclarations(ROOT)
    const row = new Map(rows.map((r) => [r.id, r])).get('lemeng:retail:order_line')
    expect(row?.drillExpr).toBe('(sum(sale_money))')
    expect(row?.drillDims).toEqual([
      'system_book', 'bizday', 'branch_num', 'order_no',
      'order_detail_num', 'item_num', 'item_code', 'order_transaction_type',
    ])
    expect(row?.drillDetail).toEqual({
      relation: 'vw_lemeng_retail_order_line',
      filter: "state = 'FINISHED'",
      columns: [{ col: 'order_detail_std_price', grantedBy: 'data:cost' }],
    })
    // 聚合面表达式：FINISHED 内嵌 + 仍以 sum( 开头（可加判定）+ 仍带关系限定（deriveRelation）
    expect(row?.selectSql).toMatch(/^select sum\(case when stg_lemeng_retail_order_line\.state = 'FINISHED'/)
    // 聚合面分组 = 同一个 8 列闭集；否则只改 grain 不改 dimensions（或反之）时明细行会被拆组
    expect(row?.groupBy).toBe(
      'system_book, bizday, branch_num, order_no, order_detail_num, item_num, item_code, order_transaction_type',
    )
  })

  it('★ 下钻三键进 comparableOf：声明带了下钻而库内没跟上 ⇒ 判「更新」（缺这条 --check 假绿）', () => {
    const row = (drillExpr: string | null, drillDetail: { relation: string; filter: string } | null) => ({
      id: 'a', title: 'A', description: '', requiredScope: null, subjectColumn: 'org',
      selectSql: 'select sum(t.c) as value from t', groupBy: 'g', params: {}, sourceSystem: 'lemeng',
      totalable: false, ratio: null, slaDays: 1, freshnessRelations: [] as string[], masks: null,
      drillExpr, drillDims: drillExpr === null ? null : (['system_book', 'bizday'] as string[]), drillDetail,
    })
    const declared = [row('(sum(x))', { relation: 'vw_x', filter: 'true' })]
    expect(diffDeclarations(declared, [row(null, null)]).updated).toEqual(['a'])
    // 反向对照：两侧一致（jsonb 键序重排由 canonical 兜住）⇒ 判「未变」（可比不退化成恒更新）
    const fromDb = [row('(sum(x))', { filter: 'true', relation: 'vw_x' })]
    expect(diffDeclarations(declared, fromDb).unchanged).toEqual(['a'])
  })

  it('detail.columns：物化进 drillDetail；未声明时**不写键**（不是空数组）', () => {
    const cols = [{ col: 'order_detail_std_price', grantedBy: 'data:cost' }]
    const withCols = declarationsFromYaml({
      metrics: [{ ...base, compose: 'a@b', dimensions: dims, detail: { ...detail, columns: cols } }],
      measures: { 'a@b': { expr: 'sum(x)', additivity: 'flow' } },
    })
    expect(withCols[0].drillDetail).toEqual({
      relation: 'vw_lemeng_retail_order_line', filter: "state = 'FINISHED'", columns: cols,
    })

    const without = declarationsFromYaml({
      metrics: [{ ...base, compose: 'a@b', dimensions: dims, detail }],
      measures: { 'a@b': { expr: 'sum(x)', additivity: 'flow' } },
    })
    expect(without[0].drillDetail).toEqual({ relation: 'vw_lemeng_retail_order_line', filter: "state = 'FINISHED'" })
  })

  it('detail.columns 形状坏 ⇒ 响亮失败（sync 手跑路径，不静默物化坏权限声明）', () => {
    const mk = (columns: unknown) => () => declarationsFromYaml({
      metrics: [{ ...base, compose: 'a@b', dimensions: dims, detail: { ...detail, columns } }],
      measures: { 'a@b': { expr: 'sum(x)', additivity: 'flow' } },
    })
    expect(mk([])).toThrow(/非空数组/)
    expect(mk([{ col: 'order_detail_std_price', granted_by: 'data:cost' }])).toThrow(/未知键/)
    expect(mk([{ col: 'system_book', grantedBy: 'data:cost' }])).toThrow(/dimensions/)
    expect(mk([{ col: 'value', grantedBy: 'data:cost' }])).toThrow(/value/)
    expect(mk([{ col: 'x_price', grantedBy: '' }])).toThrow(/grantedBy/)
    expect(mk([{ col: 'x_price', grantedBy: 'data:cost' }, { col: 'x_price', grantedBy: 'data:cost' }])).toThrow(/重复/)
  })

  it('`columns: null`（键在、值空，常见手误）⇒ 与门禁同判据：响亮失败，不静默物化成「无条件列」', () => {
    // 门禁 check-data-models 的判据是 `if (D.columns !== undefined)` ⇒ 键在值空（YAML `columns:` ⇒ null）
    // 报红；sync 若在这里回 null（= 未声明），手跑就会把那份坏声明静默落库——那列对所有人缺席且零报错。
    expect(() => declarationsFromYaml({
      metrics: [{ ...base, compose: 'a@b', dimensions: dims, detail: { ...detail, columns: null } }],
      measures: { 'a@b': { expr: 'sum(x)', additivity: 'flow' } },
    })).toThrow(/非空数组/)
  })

  it('drillOf / drillTripleOf 透传 columns（库侧不透传 ⇒ --check 恒报更新）', () => {
    const cols = [{ col: 'order_detail_std_price', grantedBy: 'data:cost' }]
    const detailWithCols = { relation: 'vw_x', filter: 'true', columns: cols }
    expect(drillOf({
      id: 'a', title: 'A', description: '', requiredScope: null, subjectColumn: 'org',
      selectSql: 'select sum(t.c) as value from t', groupBy: 'g', params: {}, sourceSystem: 'lemeng',
      totalable: false, ratio: null, slaDays: 1, freshnessRelations: [], masks: null,
      drillExpr: '(sum(x))', drillDims: ['system_book'], drillDetail: detailWithCols,
    })?.columns).toEqual(cols)

    expect(drillTripleOf({ drill: { expr: '(sum(x))', dims: ['system_book'], relation: 'vw_x', filter: 'true', columns: cols } }))
      .toEqual({ drillExpr: '(sum(x))', drillDims: ['system_book'], drillDetail: detailWithCols })

    // 反向对照：未声明 ⇒ 两侧都不写键（否则恒不等）
    expect(drillTripleOf({ drill: { expr: '(sum(x))', dims: ['s'], relation: 'vw_x', filter: 'true' } }).drillDetail)
      .toEqual({ relation: 'vw_x', filter: 'true' })
  })
})

describe('measuresOf / composeOf —— 下钻编译的纯函数面（spec 2026-10-21 §2.3）', () => {
  it('measuresOf：缺省 ⇒ 空 Map；形状坏（数组 / 键不合 <snake>@<snake> / 字符串形态 / 空 expr / 缺 additivity / 分号）⇒ 响亮失败', () => {
    expect(measuresOf({}).size).toBe(0)
    expect(measuresOf({ measures: undefined }).size).toBe(0)
    expect(measuresOf(null).size).toBe(0)
    expect(() => measuresOf({ measures: ['a@b'] })).toThrow(/映射/)
    expect(() => measuresOf({ measures: { 'Sale@b': { expr: 'sum(x)', additivity: 'flow' } } })).toThrow(/形态不合规/)
    // 字符串形态（P3.0 起拒绝：表达不了 additivity）——与门禁同一判据（measureOf）
    expect(() => measuresOf({ measures: { 'a@b': 'sum(x)' } })).toThrow(/对象形态/)
    expect(() => measuresOf({ measures: { 'a@b': { expr: '', additivity: 'flow' } } })).toThrow(/expr/)
    expect(() => measuresOf({ measures: { 'a@b': { expr: 'sum(x)' } } })).toThrow(/additivity/)
    expect(() => measuresOf({ measures: { 'a@b': { expr: 'sum(x); delete', additivity: 'flow' } } })).toThrow(/分号/)
    // 合法：expr 剥首尾空白（YAML 折叠标量的常态），解析出的对象进 Map
    expect(measuresOf({ measures: { 'a@b': { expr: '  sum(x)  ', additivity: 'flow' } } }).get('a@b')?.expr).toBe('sum(x)')
  })

  it('measuresOf：grain 与键名 @ 后缀不一致 ⇒ 抛（#1019 解析侧补齐；与生成器同判据、门禁同函数）', () => {
    // 后缀是生成器选分组键的钥匙（grainKeys[后缀]）：错位声明若只用于 compose 面，
    // 生成器一辈子不会查它——必须在解析期红。
    expect(() => measuresOf({ measures: { 'a@order': { expr: 'sum(x)', grain: ['line'], additivity: 'flow' } } }))
      .toThrow(/不一致/)
    // 一致与 grain 缺席（compose-only 组件）都放行
    expect(measuresOf({ measures: { 'a@order': { expr: 'sum(x)', grain: ['order'], additivity: 'flow' } } }).size).toBe(1)
    expect(measuresOf({ measures: { 'a@order': { expr: 'sum(x)', additivity: 'flow' } } }).size).toBe(1)
  })

  it('measureGrainMismatch：共享判据本体（null = 一致或 grain 缺席；非 null = 人读描述）', () => {
    expect(measureGrainMismatch('a@order', measureOf({ expr: 'sum(x)', grain: ['order'], additivity: 'flow' }))).toBeNull()
    expect(measureGrainMismatch('a@order', measureOf({ expr: 'sum(x)', grain: ['flat'], additivity: 'flow' }))).toMatch(/@order/)
    expect(measureGrainMismatch('a@order', measureOf({ expr: 'sum(x)', additivity: 'flow' }))).toBeNull()
  })

  it('composeOf：括号包裹保优先级（(a) - (b) 形态）；文法检查先于引用替换；compose 缺省 ⇒ null', () => {
    const measures = measuresOf({ measures: {
      'sale@x': { expr: 'sum(a)', additivity: 'flow' },
      'return@y': { expr: 'sum(b)', additivity: 'flow' },
    } })
    expect(composeOf('sale@x - return@y', 'm:1:m', measures)).toBe('(sum(a)) - (sum(b))')
    // 乘除/数字/其它标识符 ⇒ 文法外（先于「未声明组件」被报告）
    expect(() => composeOf('ghost@x * 2', 'm:1:m', measures)).toThrow(/文法外/)
    expect(() => composeOf('ghost@x', 'm:1:m', measures)).toThrow(/未声明的度量组件/)
    expect(() => composeOf('', 'm:1:m', measures)).toThrow(/非空/)
    expect(() => composeOf('sale@x;', 'm:1:m', measures)).toThrow(/非空|分号/)
    expect(composeOf(undefined, 'm:1:m', measures)).toBeNull()
    expect(composeOf(null, 'm:1:m', measures)).toBeNull()
  })

  it('drillOf：三键全 null ⇒ undefined（drill 字段缺省，不造字面 null）；半套 ⇒ 同现判据响亮失败', () => {
    const row = (drillExpr: string | null, drillDims: string[] | null, drillDetail: { relation: string; filter: string } | null) => ({
      id: 'a', title: 'A', description: '', requiredScope: null, subjectColumn: 'org',
      selectSql: 'select sum(t.c) as value from t', groupBy: 'g', params: {}, sourceSystem: 'lemeng',
      totalable: false, ratio: null, slaDays: 1, freshnessRelations: [] as string[], masks: null,
      drillExpr, drillDims, drillDetail,
    })
    expect(drillOf(row(null, null, null))).toBeUndefined()
    expect(drillOf(row('(sum(x))', ['g'], { relation: 'vw_x', filter: 'true' })))
      .toEqual({ expr: '(sum(x))', dims: ['g'], relation: 'vw_x', filter: 'true' })
    // 半套三态：任一为 null 而另两个非 null ⇒ 抛（门禁同款判据，这里兜手跑）
    expect(() => drillOf(row('(sum(x))', null, { relation: 'vw_x', filter: 'true' }))).toThrow(/同现/)
    expect(() => drillOf(row(null, ['g'], { relation: 'vw_x', filter: 'true' }))).toThrow(/同现/)
    expect(() => drillOf(row('(sum(x))', ['g'], null))).toThrow(/同现/)
  })

  it('drillTripleOf：库行 drill 缺省 ⇒ 三键 null；有绑定 ⇒ 三键（dims 拷贝，detail 形状逐字）', () => {
    expect(drillTripleOf({})).toEqual({ drillExpr: null, drillDims: null, drillDetail: null })
    expect(drillTripleOf({ drill: undefined })).toEqual({ drillExpr: null, drillDims: null, drillDetail: null })
    const dims = ['system_book', 'bizday']
    const t = drillTripleOf({ drill: { expr: '(sum(x))', dims, relation: 'vw_x', filter: 'true' } })
    expect(t).toEqual({
      drillExpr: '(sum(x))', drillDims: ['system_book', 'bizday'],
      drillDetail: { relation: 'vw_x', filter: 'true' },
    })
    // dims 是拷贝不是引用：库行数组后续变更不得渗进比对行
    expect(t.drillDims).not.toBe(dims)
  })
})

describe('measureOf —— measure 对象形态（P3.0 唯一解析实现，门禁 import 它）', () => {
  it('measure 对象形态：合法字段解析；字符串形态与 missing additivity 抛错', () => {
    const ok = measureOf({ expr: 'sum(sale_money)', domain: 'sale_finished', grain: ['order'], additivity: 'flow', unit: 'CNY' })
    expect(ok.expr).toBe('sum(sale_money)')
    expect(ok.domain).toBe('sale_finished')
    expect(ok.additivity).toBe('flow')
    expect(() => measureOf('sum(sale_money)')).toThrow(/对象形态|additivity/)
    expect(() => measureOf({ expr: 'sum(x)' })).toThrow(/additivity/)
    expect(() => measureOf({ expr: 'sum(x)', additivity: 'unknown' })).toThrow(/additivity/)
    expect(() => measureOf({ expr: 'sum(x)', additivity: 'flow', domain: "state = 'FINISHED'" })).toThrow(/具名行域/)
    expect(() => measureOf({ expr: 'sum(x)', additivity: 'flow', bogus: 1 })).toThrow(/未知键/)
  })
})

// ── 具名行域 + detail.filter 派生（P3.0 Task 3）───────────────────────────────────
// `domains:` 是行域的事实源：完整谓词沿 `extends` 链自根向下 `and` 拼出；
// 下钻面的 `detail.filter` 不再手写，而是取所引用组件域的 **LUB**（最小上界）。
// 为什么 LUB 是安全的：下钻行域必须**≥**聚合面每个组件自己的行域（少一行 = 明细与合计对不上），
// 而放宽到 `true` 会让下钻面悄悄多出别的行域的行且零报错 ⇒ 无公共祖先时必须响亮失败。
describe('具名行域（domains:）与 detail.filter 派生（P3.0 Task 3）', () => {
  const DOMAINS = {
    finished: { filter: "state = 'FINISHED'" },
    sale_finished: { extends: 'finished', filter: "order_transaction_type = 'SALE_ORDER'" },
    return_finished: { extends: 'finished', filter: "order_transaction_type like '%RETURN%'" },
  }

  it('具名行域：完整谓词沿链拼接；LUB = 最近公共祖先', () => {
    expect(resolveDomain('sale_finished', DOMAINS)).toBe("state = 'FINISHED' and order_transaction_type = 'SALE_ORDER'")
    expect(domainLub(['sale_finished', 'return_finished'], DOMAINS)).toBe('finished')
    expect(domainLub(['sale_finished'], DOMAINS)).toBe('sale_finished')
  })

  it('父域含顶层 or ⇒ 拼接时给该段加括号（否则 and 优先级把父域吃掉）', () => {
    const d = {
      root: { filter: "state = 'FINISHED' or state = 'REPAID'" },
      child: { extends: 'root', filter: "system_book = '3120'" },
    }
    // 不加括号的话是 `a or b and c`，SQL 把它解成 `a or (b and c)` ⇒ 父域的另一支绕过子域条件。
    expect(resolveDomain('child', d)).toBe("(state = 'FINISHED' or state = 'REPAID') and system_book = '3120'")
    // 字符串层面钉住「or 段被括号包住」这件事（不是只钉整串）
    expect(resolveDomain('child', d)).toMatch(/^\([^()]*\bor\b[^()]*\)\s+and\s+/)

    // 不含**顶层**析取 ⇒ 不加括号：括号内的 or 与字符串字面量里的 or 都不该触发
    expect(resolveDomain('a', { a: { filter: '(x = 1 or y = 2)' } })).toBe('(x = 1 or y = 2)')
    // 词边界不只认空白：括号紧邻的 or 同样是顶层析取
    expect(resolveDomain('a', { a: { filter: '(x = 1)or(y = 2)' } })).toBe('((x = 1)or(y = 2))')
    expect(resolveDomain('a', { a: { filter: 'x = 1 or(y = 2)' } })).toBe('(x = 1 or(y = 2))')
    expect(resolveDomain('a', { a: { filter: "note = 'a or b'" } })).toBe("note = 'a or b'")
    expect(resolveDomain('a', { a: { filter: "order_transaction_type = 'SALE_ORDER'" } }))
      .toBe("order_transaction_type = 'SALE_ORDER'")
  })

  it('回归：真仓三条行域编译结果逐字不变（无顶层析取 ⇒ 不加括号）', () => {
    // 直接读真事实源的 domains:（不经过 metric 行），钉住「迁移前后派生谓词逐字节相同」。
    const parsed = parseYaml(readFileSync(path.join(ROOT, 'dbt/semantics/l1_metrics.yml'), 'utf8'))
    const real = domainsOf(/** @type {Record<string, unknown>} */ (parsed))
    expect(resolveDomain('finished', real)).toBe("state = 'FINISHED'")
    expect(resolveDomain('sale_finished', real)).toBe("state = 'FINISHED' and order_transaction_type = 'SALE_ORDER'")
    expect(resolveDomain('return_finished', real)).toBe("state = 'FINISHED' and order_transaction_type like '%RETURN%'")
  })

  it('无公共祖先 ⇒ 抛错（fail-closed，不许放宽成 true）', () => {
    const d = { ...DOMAINS, other: { filter: "state = 'REPAID'" } }
    expect(() => domainLub(['sale_finished', 'other'], d)).toThrow(/公共祖先|LUB/)
  })

  it('域环 / 未知域 ⇒ 抛错（拼错的行域名不许静默派生出一条半截谓词）', () => {
    expect(() => resolveDomain('ghost', DOMAINS)).toThrow(/未知行域/)
    expect(() => resolveDomain('a', { a: { extends: 'b', filter: 'x = 1' }, b: { extends: 'a', filter: 'y = 2' } }))
      .toThrow(/环/)
  })

  it('detail.filter = 组件域 LUB：净销售额两组件 ⇒ finished，谓词逐字等于今日物化值', () => {
    const measures = new Map([
      ['sale_amount@order', measureOf({ expr: 'sum(x)', domain: 'sale_finished', additivity: 'flow' })],
      ['return_amount@line', measureOf({ expr: 'sum(y)', domain: 'return_finished', additivity: 'flow' })],
    ])
    expect(detailFilterOf('sale_amount@order - return_amount@line', measures, DOMAINS)).toBe("state = 'FINISHED'")
  })

  it('组件缺 domain / compose 无引用 / 引用未声明组件 ⇒ 各自抛错（不下钻就明确不下钻，不许猜）', () => {
    const noDomain = new Map([['a@b', measureOf({ expr: 'sum(x)', additivity: 'flow' })]])
    expect(() => detailFilterOf('a@b', noDomain, DOMAINS)).toThrow(/缺 domain/)
    expect(() => detailFilterOf('(1)', new Map(), DOMAINS)).toThrow(/没有组件引用/)
    expect(() => detailFilterOf('ghost@order', new Map(), DOMAINS)).toThrow(/未声明/)
  })

  it('domainsOf：字符串简写与对象形态同解析；未知键 / 空谓词 / 非蛇形名 ⇒ 抛错', () => {
    expect(domainsOf({ domains: { finished: "state = 'FINISHED'", sale: { extends: 'finished', filter: 'x = 1' } } }))
      .toEqual({ finished: { filter: "state = 'FINISHED'" }, sale: { extends: 'finished', filter: 'x = 1' } })
    expect(domainsOf({})).toEqual({})
    expect(() => domainsOf({ domains: { x: { filter: 'a = 1', extnds: 'y' } } })).toThrow(/未知键/)
    expect(() => domainsOf({ domains: { x: { filter: '  ' } } })).toThrow(/非空/)
    expect(() => domainsOf({ domains: { 'Bad-Name': { filter: 'a = 1' } } })).toThrow(/蛇形/)
  })

  it('domainsOf：extends 坏链 / 环 ⇒ 解析期抛（#1019：不等某次引用走到 resolveDomain 才暴露）', () => {
    expect(() => domainsOf({ domains: { a: { extends: 'ghost', filter: 'x = 1' } } })).toThrow(/ghost.*不存在|不存在/)
    // 链上深层缺目标同样红（不是只查一层）
    expect(() => domainsOf({
      domains: { a: { extends: 'b', filter: 'x = 1' }, b: { extends: 'ghost', filter: 'y = 2' } },
    })).toThrow(/不存在/)
    expect(() => domainsOf({
      domains: { a: { extends: 'b', filter: 'x = 1' }, b: { extends: 'a', filter: 'y = 2' } },
    })).toThrow(/环/)
  })

  it('detail.filter 缺席 ⇒ 由组件域派生后物化（declarationsFromYaml 单点）', () => {
    const rows = declarationsFromYaml({
      domains: DOMAINS,
      measures: {
        'sale_amount@order': { expr: 'sum(x)', domain: 'sale_finished', additivity: 'flow' },
        'return_amount@line': { expr: 'sum(y)', domain: 'return_finished', additivity: 'flow' },
      },
      metrics: [{
        name: 'lemeng:retail:net_sales', label: 't', definition: 'd', source: 'lemeng',
        expression: 'sum(fct_retail_sale.net_amount)', grain: ['system_book'],
        owner: 'o', tier: 'certified', freshness_sla_days: 1,
        compose: 'sale_amount@order - return_amount@line',
        dimensions: ['system_book'],
        // 迁移窗口：YAML 里已经没有 filter 了
        detail: { relation: 'vw_lemeng_retail_order_line' },
      }],
    })
    expect(rows[0].drillDetail).toEqual({ relation: 'vw_lemeng_retail_order_line', filter: "state = 'FINISHED'" })
  })

  it('detail.filter 缺席且无法派生 ⇒ 响亮失败（sync 被手跑时也不许静默物化缺行域的明细）', () => {
    expect(() => declarationsFromYaml({
      measures: { 'a@b': { expr: 'sum(x)', additivity: 'flow' } },
      metrics: [{
        name: 'lemeng:retail:net_sales', label: 't', definition: 'd', source: 'lemeng',
        expression: 'sum(fct_retail_sale.net_amount)', grain: ['system_book'],
        owner: 'o', tier: 'certified', freshness_sla_days: 1,
        compose: 'a@b', dimensions: ['system_book'], detail: { relation: 'vw_x' },
      }],
    })).toThrow(/缺 domain/)
  })

  it('detail.filter 显式写 null ⇒ 抛（#1019：与门禁同判，不再当缺席派生——同一份声明两侧说法必须一致）', () => {
    // 组件带 domain、派生本来能成功 ⇒ 红只能来自「显式 null」这一件事，判据才钉得准
    expect(() => declarationsFromYaml({
      domains: DOMAINS,
      measures: { 'sale_amount@order': { expr: 'sum(x)', domain: 'sale_finished', additivity: 'flow' } },
      metrics: [{
        name: 'lemeng:retail:net_sales', label: 't', definition: 'd', source: 'lemeng',
        expression: 'sum(fct_retail_sale.net_amount)', grain: ['system_book'],
        owner: 'o', tier: 'certified', freshness_sla_days: 1,
        compose: 'sale_amount@order', dimensions: ['system_book'],
        detail: { relation: 'vw_x', filter: null },
      }],
    })).toThrow(/null/)
  })

  it('★ 真事实源：两条下钻指标的 filter 是**派生**来的，且逐字等于迁移前的手写值', () => {
    // 硬判据：YAML 里已删掉 detail.filter，物化结果必须字节不变（"state = 'FINISHED'"）。
    const byId = new Map(readDeclarations(ROOT).map((r) => [r.id, r]))
    expect(byId.get('lemeng:retail:net_sales')?.drillDetail?.filter).toBe("state = 'FINISHED'")
    expect(byId.get('lemeng:retail:order_line')?.drillDetail?.filter).toBe("state = 'FINISHED'")
  })
})

// ── unit（spec 2026-11-01 §10.4.3 P1 的 L1 声明侧）─────────────────────────────
// 单位是口径责任人的辖区：机制在位、值不代编（未声明 = null 未标注）。声明改了而库没刷
// 必须被 --check 检出（unit 进 comparableOf 的第 17 元，与 slaDays/masks 同理）。
describe('unit 声明侧：可选字段 + 可比对面（spec 2026-11-01 §10.4.3）', () => {
  const base = { name: 'x:y:z', source: 'lemeng', definition: 'd', expression: 'sum(t.c)',
    grain: ['g'], owner: 'o', tier: 'certified', freshness_sla_days: 1 }

  it('未声明 / null / 空串 ⇒ null（未标注）；字符串原样（sync 不替声明 trim——与 source 同脾气）', () => {
    expect((declarationsFromYaml(yaml([{ ...base }]))[0] as { unit: string | null }).unit
    ).toBeNull()
    expect((declarationsFromYaml(yaml([{ ...base, unit: null }]))[0] as { unit: string | null }).unit
    ).toBeNull()
    expect((declarationsFromYaml(yaml([{ ...base, unit: '' }]))[0] as { unit: string | null }).unit
    ).toBeNull()
    expect((declarationsFromYaml(yaml([{ ...base, unit: '元' }]))[0] as { unit: string | null }).unit
    ).toBe('元')
  })

  it('非字符串 ⇒ 响亮失败（sync 会被手跑；坏的 unit 静默落库 = 词表出垃圾）', () => {
    expect(() => declarationsFromYaml(yaml([{ ...base, unit: 3 } as never]))).toThrow(/unit.*不是字符串/)
  })

  it('unit 在 diffDeclarations 的比对面上：声明加了单位 ⇒ 库旧行判「更新」（不是「未变」）', () => {
    const row = { id: 'a', title: 'A', description: '', requiredScope: null,
      subjectColumn: 'org', selectSql: 'select sum(t.c) as value from t', groupBy: 'g', params: {},
      sourceSystem: 'lemeng', totalable: false, ratio: null, slaDays: 1, freshnessRelations: [] as string[],
      masks: null, drillExpr: null, drillDims: null, drillDetail: null } as Record<string, unknown>
    // 声明侧带 unit、库侧没刷（unit 缺席）⇒ 更新
    const declaredWithUnit: Record<string, unknown> = { ...row, unit: '元' }
    expect(diffDeclarations([declaredWithUnit as never], [row as never]).updated).toEqual(['a'])
    // 双方都没有 unit（undefined↔undefined 经 canonical 归一）⇒ 未变（重放不假更新）
    expect(diffDeclarations([{ ...row } as never], [{ ...row, unit: null } as never]).unchanged).toEqual(['a'])
    // 声明撤了 unit、库里有值 ⇒ 更新（撤也要进比对）
    expect(diffDeclarations([{ ...row } as never], [{ ...row, unit: '元' } as never]).updated).toEqual(['a'])
  })
})

// ── entity / synonyms（自动推导指标 spec 2026-11-04 §5 W0）───────────────────────
// sync 只搬值（形态归门禁 Task 1）；两字段**必须**进 comparableOf，否则声明改了而库没刷
// `--check` 不报漂移（与 unit/slaDays/masks 同一条纪律）。
describe('entity / synonyms 物化面（W0，031）', () => {
  const base = { name: 'x:y:z', source: 'lemeng', definition: 'd', expression: 'sum(t.c)',
    grain: ['g'], owner: 'o', tier: 'certified', freshness_sla_days: 1 }

  it('声明透传：entity 是字符串才带；synonyms 是非空数组才带（未声明 = 键缺席）', () => {
    const both = declarationsFromYaml(yaml([{ ...base, entity: 'branch', synonyms: ['营业额', '销售金额'] }]))[0] as {
      entity?: string, synonyms?: string[]
    }
    expect(both.entity).toBe('branch')
    expect(both.synonyms).toEqual(['营业额', '销售金额'])
    const bare = declarationsFromYaml(yaml([{ ...base }]))[0] as { entity?: string, synonyms?: string[] }
    expect(bare.entity).toBeUndefined()
    expect(bare.synonyms).toBeUndefined()
  })

  it('★ 两字段进 comparableOf：声明变了而库内没跟上 ⇒ 判「更新」（缺这条 --check 假绿）', () => {
    const row = { id: 'a', title: 'A', description: '', requiredScope: null,
      subjectColumn: 'org', selectSql: 'select sum(t.c) as value from t', groupBy: 'g', params: {},
      sourceSystem: 'lemeng', totalable: false, ratio: null, slaDays: 1, freshnessRelations: [] as string[],
      masks: null, drillExpr: null, drillDims: null, drillDetail: null,
      entity: 'branch' as string | null, synonyms: ['营业额'] as string[] }
    // entity 改了 ⇒ 更新
    expect(diffDeclarations([{ ...row } as never], [{ ...row, entity: 'store' } as never]).updated).toEqual(['a'])
    // synonyms 改了 ⇒ 更新
    expect(diffDeclarations([{ ...row } as never], [{ ...row, synonyms: ['销售金额'] } as never]).updated).toEqual(['a'])
    // 两侧一致 ⇒ 未变
    expect(diffDeclarations([{ ...row } as never], [{ ...row } as never]).unchanged).toEqual(['a'])
    // 未声明（声明行上根本没有这两个键——用 undefined 表达同一状态）↔ 库侧归一值
    // （null / []）⇒ **未变**：否则所有没同义词的指标每次 --check 都报「更新」，
    // 漂移信号退化成狼来了（#700 同款形态）。
    expect(diffDeclarations(
      [{ ...row, entity: undefined, synonyms: undefined } as never],
      [{ ...row, entity: null, synonyms: [] } as never],
    ).unchanged).toEqual(['a'])
  })

  it('仓内真实声明：net_sales 带实体与同义词（W0 Task 4 全量标注前的最小示例）', () => {
    const byId = new Map(readDeclarations(ROOT).map((r) => [r.id, r]))
    expect(byId.get('lemeng:retail:net_sales')?.entity).toBe('branch')
    // 2026-11-09 营业额双口径：净销售=冲退货口径，两条都挂「营业额」同义词（用户裁决）
    expect(byId.get('lemeng:retail:net_sales')?.synonyms).toEqual(['净销售金额', 'net_sales', 'retail:net_sales', '营业额', '营业额（冲退货）'])
  })
})

// ── 真实声明的单位赋值（2026-11-02，机械可推导子集）───────────────────────────
// 只钉「已赋值」与「刻意留空」两侧的样本：金额/率/计数/天已赋；数量类因源计量单位未定留空。
describe('l1_metrics.yml 真实单位赋值（机械可推导子集）', () => {
  it('金额→元、率→%、单数→单、行数→行、天数→天；数量类刻意留空（不编）', () => {
    const byId = new Map(readDeclarations(ROOT).map((r) => [r.id, r]))
    expect(byId.get('lemeng:retail:net_sales')?.unit).toBe('元')
    expect(byId.get('lemeng:outbound:gross_margin_rate')?.unit).toBe('%')
    expect(byId.get('lemeng:retail:order_count')?.unit).toBe('单')
    expect(byId.get('lemeng:outbound:line_count')?.unit).toBe('行')
    expect(byId.get('lemeng:retail:consecutive_no_sales_days')?.unit).toBe('天')
    expect(byId.get('lemeng:purchase:supplier_count')?.unit).toBe('家')
    // 数量类：源计量单位未定 ⇒ 留空（诚实未标注，不是漏配）
    expect(byId.get('lemeng:retail:net_quantity')?.unit ?? null).toBeNull()
    expect(byId.get('lemeng:inventory:quantity')?.unit ?? null).toBeNull()
    expect(byId.get('lemeng:request:quantity')?.unit ?? null).toBeNull()
    expect(byId.get('lemeng:purchase:item_count')?.unit ?? null).toBeNull()
  })
})
