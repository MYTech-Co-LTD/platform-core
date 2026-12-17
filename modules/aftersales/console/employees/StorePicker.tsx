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
          all.push(...paged.items.map((s) => ({ code: s.code, name: s.name })))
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
      options={props.stores.map((s) => ({ value: s.code, label: `${s.name}（${s.code}）` }))}
      placeholder={props.placeholder ?? '搜索门店名称或编码'}
      style={{ width: '100%' }}
    />
  )
}
