// StorePicker.tsx — 人员页的门店多选（2026-12-17，#3272）。
//
// 为什么一次拉全、前端过滤：门店是几百家的量级（山海 375 家），管理端 `GET /stores` 每页上限
// 100 ⇒ 4 次请求拉完；之后下拉里按「名称（编码）」本地过滤，比每次敲键发一次请求简单，
// 且已选门店的名字一定解析得出来（远程搜索拿不到「不在当前搜索结果里」的已选项标签）。
//
// 失败不阻断：拉不到门店时 `stores` 为空——已选编码仍以编码本身显示，编辑/新建照常可提交
// （服务端会校验编码是否在本租户的门店档案里）。
import { useEffect, useState } from 'react'
import { Select } from 'antd'
import { apiGet } from '../lib/api'
import type { Paged, StoreItem } from '../../api-types'

export interface StoreLite {
  code: string
  name: string
  /**
   * 提报主体种类（#3313）：`external` = 登记过的外部客户（独立账套的客户，不是门店）。
   * 老服务端不回该字段 ⇒ undefined ⇒ 按普通门店展示。
   */
  kind?: 'branch' | 'external'
}

/** 选项标签：`名称（编码）`；外部客户再带一个认得出的尾巴，别被当成普通门店误选。 */
export function storeOptionLabel(s: StoreLite): string {
  return `${s.name}（${s.code}）${s.kind === 'external' ? '· 外部客户' : ''}`
}

/** 一次性拉全量门店；失败 ⇒ 空数组（调用方按编码兜底显示）。 */
export function useAllStores(): { stores: StoreLite[]; failed: boolean } {
  const [state, setState] = useState<{ stores: StoreLite[]; failed: boolean }>({ stores: [], failed: false })
  useEffect(() => {
    let alive = true
    const run = async (): Promise<void> => {
      try {
        const all: StoreLite[] = []
        for (let page = 1; page <= 100; page++) {
          const paged = await apiGet<Paged<StoreItem>>(`/stores?page=${page}&size=100`)
          all.push(...paged.items.map((s) => ({ code: s.code, name: s.name, kind: s.kind })))
          if (all.length >= paged.total || paged.items.length === 0) break
        }
        if (alive) setState({ stores: all, failed: false })
      } catch {
        if (alive) setState({ stores: [], failed: true })
      }
    }
    void run()
    return () => { alive = false }
  }, [])
  return state
}

/**
 * 多选框里最多铺开的标签数（#3311）。员工门店数上限取消后，一个区域经理可能挂上百家店——
 * 不折叠的话每个标签独占一行，弹窗被撑到一屏多高，姓名/手机号得翻上去才看得见。
 * 只是**显示**折叠：`value` 仍是全量，提交体不受影响。
 */
export const MAX_VISIBLE_STORE_TAGS = 8

/**
 * 受控多选（可直接放进 `Form.Item`：Form 注入的 `value` / `onChange` 原样接住）。
 * 编码不在 `stores` 里时按编码原样显示——不让「已选但解析不到名字」变成空白。
 */
export function StorePicker(props: {
  value?: string[]
  onChange?: (codes: string[]) => void
  stores: StoreLite[]
  placeholder?: string
}) {
  return (
    <Select
      mode="multiple"
      showSearch
      optionFilterProp="label"
      value={props.value ?? []}
      onChange={(v: string[]) => props.onChange?.(v)}
      options={props.stores.map((s) => ({ value: s.code, label: storeOptionLabel(s) }))}
      placeholder={props.placeholder ?? '搜索门店名称或编码'}
      // 用固定条数而不是 'responsive'：后者靠量宽度决定折几个，测试环境（happy-dom）量出来
      // 恒为 0 ⇒ 标签全部折没，断言不到；固定条数在各环境下表现一致。
      maxTagCount={MAX_VISIBLE_STORE_TAGS}
      maxTagPlaceholder={(omitted) => `+ ${omitted.length} 家`}
      style={{ width: '100%' }}
    />
  )
}
