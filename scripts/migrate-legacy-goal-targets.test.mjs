import { describe, expect, it } from 'vitest'
import { mapLevel } from './migrate-legacy-goal-targets.mjs'

describe('mapLevel', () => {
  it('store / war_zone / region_l2 / total 各归其位', () => {
    expect(mapLevel({ target_level: 'breakdown', breakdown_level: 'store', branch_num: '92' })).toBe('store')
    expect(mapLevel({ target_level: 'breakdown', breakdown_level: 'war_zone', branch_num: 'ALL' })).toBe('war_zone')
    expect(mapLevel({ target_level: 'breakdown', breakdown_level: 'region_l2', branch_num: 'ALL' })).toBe('region_l2')
    expect(mapLevel({ target_level: 'total', breakdown_level: null, branch_num: 'ALL' })).toBe('total')
  })
  it('total + breakdown=store 但 branch=ALL 仍是 total（legacy 3 条）', () => {
    expect(mapLevel({ target_level: 'total', breakdown_level: 'store', branch_num: 'ALL' })).toBe('total')
  })
  it('空 breakdown 的 breakdown 行进 unmapped，不猜', () => {
    expect(mapLevel({ target_level: 'breakdown', breakdown_level: null, branch_num: '92' })).toBe('unmapped')
  })
})
