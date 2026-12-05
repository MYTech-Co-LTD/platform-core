// dimension-labels.test.ts — 维度名称解析的纯函数面（issue #857）
//
// 钉三件事：① 标签**插在对应键之后**且原 key 保留；② 查不到的键给 `null`（不猜、不抛）；
// ③ 没有键列的形态（`args.total` 的单行）**原样返回**——合计/明细的整形不能互相污染。
import { describe, expect, it } from 'vitest'
import { decorateWithLabels, loadDimensionLookup, type DimensionLookup } from './dimension-labels'

const LOOKUP: DimensionLookup = {
  brandByBook: new Map([
    ['3120', '熊喵鲜生'],
    ['64188', '品品甜'],
  ]),
  branchNameByKey: new Map([
    ['3120|142', '品品甜折扣昆明壹号广场店'],
    ['64188|1', '甜选蒙自1店'],
  ]),
  regionByKey: new Map([
    ['3120|25422', { name: '东部一区', l1: '东部战区' }],
    ['3120|21278', { name: '其余门店1', l1: null }],
  ]),
  clientNameByFid: new Map([
    ['003120990000212', '品品甜保山腾冲1店'],
  ]),
  supplierNameByNum: new Map([
    ['312000885', '云南某某食品有限公司'],
  ]),
  itemNameByKey: new Map([
    ['3120|312000123', '红提 500g'],
  ]),
  itemNameByNum: new Map([['312000123', '红提 500g']]),
}

describe('decorateWithLabels —— 键之后插标签，原 key 保留', () => {
  it('★ item_num ⇒ 紧跟 item_name；按 (账套, 商品号) 取名（同号两账套不同商品不串名）', () => {
    const lookup = {
      ...LOOKUP,
      itemNameByKey: new Map([['3120|1772', '核桃仁'], ['64188|1772', '大闸蟹']]),
      itemNameByNum: new Map(),   // 有分歧 ⇒ 无趴底
    }
    const out = decorateWithLabels(
      { columns: ['system_book', 'item_num', 'value'], rows: [['3120', '1772', 10], ['64188', '1772', 5], ['3120', '999', 1]] },
      lookup,
    )
    expect(out.columns).toEqual(['system_book', 'brand_name', 'item_num', 'item_name', 'value'])
    expect(out.rows.map((r) => r[3])).toEqual(['核桃仁', '大闸蟹', null])
  })

  it('结果集无 system_book ⇒ 用跨账套唯一名兜底', () => {
    const out = decorateWithLabels(
      { columns: ['item_num', 'value'], rows: [['123', 1]] },
      { ...LOOKUP, itemNameByKey: new Map(), itemNameByNum: new Map([['123', '苹果']]) },
    )
    expect(out.rows[0]).toEqual(['123', '苹果', 1])
  })

  it('D1 system_book + branch_num ⇒ 各自后面紧跟 brand_name / branch_name', () => {
    const out = decorateWithLabels(
      {
        columns: ['system_book', 'bizday', 'branch_num', 'value'],
        rows: [['3120', '2026-10-16', 142, 1234.5]],
      },
      LOOKUP,
    )
    expect(out.columns).toEqual(['system_book', 'brand_name', 'bizday', 'branch_num', 'branch_name', 'value'])
    expect(out.rows).toEqual([['3120', '熊喵鲜生', '2026-10-16', 142, '品品甜折扣昆明壹号广场店', 1234.5]])
  })

  it('D2 查不到的键 ⇒ null（不猜、不抛），其余列不受影响', () => {
    const out = decorateWithLabels(
      { columns: ['system_book', 'branch_num', 'value'], rows: [['3120', 999, 7]] },
      LOOKUP,
    )
    expect(out.rows).toEqual([['3120', '熊喵鲜生', 999, null, 7]])
  })

  it('D3 账套没登记品牌 ⇒ brand_name 为 null（新账套不静默借用别人的品牌）', () => {
    const out = decorateWithLabels(
      { columns: ['system_book', 'value'], rows: [['9999', 1]] },
      LOOKUP,
    )
    expect(out.rows).toEqual([['9999', null, 1]])
  })

  it('D4 没有键列（args.total 的单行）⇒ 原样返回，列名与行都不动', () => {
    const input = { columns: ['total'], rows: [[1470.5]] }
    const out = decorateWithLabels(input, LOOKUP)
    expect(out.columns).toEqual(['total'])
    expect(out.rows).toEqual([[1470.5]])
  })

  it('D5 空结果集 ⇒ 列扩了、行仍是空（表头与数据同形）', () => {
    const out = decorateWithLabels({ columns: ['system_book', 'branch_num', 'value'], rows: [] }, LOOKUP)
    expect(out.columns).toEqual(['system_book', 'brand_name', 'branch_num', 'branch_name', 'value'])
    expect(out.rows).toEqual([])
  })

  it('D6 region_id ⇒ 紧跟 region_name + region_l1（一级为空给 null，不拿二级名去截）', () => {
    const out = decorateWithLabels(
      { columns: ['system_book', 'region_id', 'value'], rows: [['3120', 25422, 1], ['3120', 21278, 2]] },
      LOOKUP,
    )
    expect(out.columns).toEqual(['system_book', 'brand_name', 'region_id', 'region_name', 'region_l1', 'value'])
    expect(out.rows).toEqual([
      ['3120', '熊喵鲜生', 25422, '东部一区', '东部战区', 1],
      ['3120', '熊喵鲜生', 21278, '其余门店1', null, 2],
    ])
  })

  it('D7 标签列**已存在**（marts 已物化 region_name）⇒ 不重复插、不覆盖原值，缺的照插', () => {
    // 场景：消费方直接查 `dim_lemeng_branch`（#883）⇒ 结果集里 region_name 已在。
    // 期望：region_name 不重复出现、原值不动；**缺的 region_l1 仍补上**（插在键列之后）。
    const out = decorateWithLabels(
      {
        columns: ['system_book', 'region_id', 'region_name', 'value'],
        rows: [['3120', 25422, '东部一区', 1]],
      },
      LOOKUP,
    )
    expect(out.columns).toEqual([
      'system_book', 'brand_name', 'region_id', 'region_l1', 'region_name', 'value',
    ])
    expect(out.rows).toEqual([['3120', '熊喵鲜生', 25422, '东部战区', '东部一区', 1]])
  })

  it('D9 client_fid ⇒ 紧跟 client_name；查不到 / 空值给 null（不猜），原 key 保留', () => {
    const out = decorateWithLabels(
      {
        columns: ['system_book', 'client_fid', 'value'],
        rows: [
          ['3120', '003120990000212', 900],
          ['3120', '009999999999999', 100],
          ['3120', null, 10],
        ],
      },
      LOOKUP,
    )
    expect(out.columns).toEqual(['system_book', 'brand_name', 'client_fid', 'client_name', 'value'])
    expect(out.rows).toEqual([
      ['3120', '熊喵鲜生', '003120990000212', '品品甜保山腾冲1店', 900],
      ['3120', '熊喵鲜生', '009999999999999', null, 100],
      ['3120', '熊喵鲜生', null, null, 10],
    ])
  })

  it('D10 supplier_num ⇒ 紧跟 supplier_name；查不到给 null，原 key 保留', () => {
    const out = decorateWithLabels(
      {
        columns: ['system_book', 'supplier_num', 'value'],
        rows: [
          ['3120', '312000885', 60800.85],
          ['3120', '999999999', 12],
        ],
      },
      LOOKUP,
    )
    expect(out.columns).toEqual(['system_book', 'brand_name', 'supplier_num', 'supplier_name', 'value'])
    expect(out.rows).toEqual([
      ['3120', '熊喵鲜生', '312000885', '云南某某食品有限公司', 60800.85],
      ['3120', '熊喵鲜生', '999999999', null, 12],
    ])
  })

  it('D8 标签列全已存在 ⇒ 无重名列，且表头与行体**同长**（不错位）', () => {
    const out = decorateWithLabels(
      {
        columns: ['system_book', 'branch_num', 'region_id', 'region_name', 'region_l1'],
        rows: [['3120', 142, 25422, '东部一区', '东部战区']],
      },
      LOOKUP,
    )
    // 战区两个标签都已在 ⇒ 一个都不补；品牌/门店名缺 ⇒ 各补一个。
    expect(out.columns).toEqual([
      'system_book', 'brand_name', 'branch_num', 'branch_name', 'region_id', 'region_name', 'region_l1',
    ])
    expect(new Set(out.columns).size).toBe(out.columns.length)
    expect(out.rows[0]).toHaveLength(out.columns.length)
  })
})

describe('loadDimensionLookup —— 取不到就返回 null（缺账不反噬主查询）', () => {
  it('L1 四条小查询都成功 ⇒ 建出四张映射（战区含 region_l1 的空值语义；客户只收唯一编号）', async () => {
    const exec = async (sql: string) => {
      if (sql.includes('dim_brand')) return { columns: ['b', 'brand_name'], rows: [['3120', '熊喵鲜生']] }
      if (sql.includes('dim_region')) {
        return {
          columns: ['b', 'r', 'region_name', 'region_l1'],
          rows: [['3120', 25422, '东部一区', '东部战区'], ['3120', 21278, '其余门店1', null]],
        }
      }
      if (sql.includes('dim_lemeng_client')) {
        return {
          columns: ['c', 'name', 'n'],
          rows: [['003120990000212', '品品甜保山腾冲1店', 1], ['000000000000001', '两账套同名号', 2]],
        }
      }
      if (sql.includes('fct_purchase')) {
        return {
          columns: ['s', 'name', 'n'],
          rows: [['312000885', '云南某某食品有限公司', 1], ['312000404', '同名多写', 2]],
        }
      }
      return { columns: ['b', 'n', 'name'], rows: [['3120', 142, '某店']] }
    }
    const lk = await loadDimensionLookup(exec)
    expect(lk?.brandByBook.get('3120')).toBe('熊喵鲜生')
    expect(lk?.branchNameByKey.get('3120|142')).toBe('某店')
    expect(lk?.regionByKey.get('3120|25422')).toEqual({ name: '东部一区', l1: '东部战区' })
    expect(lk?.regionByKey.get('3120|21278')).toEqual({ name: '其余门店1', l1: null })
    expect(lk?.clientNameByFid.get('003120990000212')).toBe('品品甜保山腾冲1店')
    expect(lk?.clientNameByFid.has('000000000000001')).toBe(false)
    expect(lk?.supplierNameByNum.get('312000885')).toBe('云南某某食品有限公司')
    expect(lk?.supplierNameByNum.has('312000404')).toBe(false)
  })

  it('L4 采购表缺席 ⇒ 只有供应商名缺席，其余照常', async () => {
    const exec = async (sql: string) => {
      if (sql.includes('dim_brand')) return { columns: ['b', 'brand_name'], rows: [['3120', '熊喵鲜生']] }
      if (sql.includes('dim_region')) return { columns: ['b', 'r', 'region_name', 'region_l1'], rows: [] }
      if (sql.includes('dim_lemeng_client')) return { columns: ['c', 'name', 'n'], rows: [] }
      if (sql.includes('fct_purchase')) throw new Error('relation "fct_purchase" does not exist')
      return { columns: ['b', 'n', 'name'], rows: [['3120', 142, '某店']] }
    }
    const lk = await loadDimensionLookup(exec)
    expect(lk?.branchNameByKey.get('3120|142')).toBe('某店')
    expect(lk?.supplierNameByNum.size).toBe(0)
  })

  it('L3 客户维缺席（只有它抛错）⇒ 其余三张映射照常，客户名缺席（不反噬）', async () => {
    const exec = async (sql: string) => {
      if (sql.includes('dim_brand')) return { columns: ['b', 'brand_name'], rows: [['3120', '熊喵鲜生']] }
      if (sql.includes('dim_region')) return { columns: ['b', 'r', 'region_name', 'region_l1'], rows: [] }
      if (sql.includes('dim_lemeng_client')) throw new Error('relation "dim_lemeng_client" does not exist')
      return { columns: ['b', 'n', 'name'], rows: [['3120', 142, '某店']] }
    }
    const lk = await loadDimensionLookup(exec)
    expect(lk?.branchNameByKey.get('3120|142')).toBe('某店')
    expect(lk?.clientNameByFid.size).toBe(0)
  })

  it('L2 维表缺席（抛错）⇒ null，调用方据此不加名称列', async () => {
    const exec = async () => {
      throw new Error('relation "dim_brand" does not exist')
    }
    expect(await loadDimensionLookup(exec)).toBeNull()
  })
})
