// settings/index.tsx — 售后设置（2026-12-10）：字典 + 规则。
//
// 为什么不是「字典把规则吞掉」：规则带 refund_ratio，参与金额计算，是行为配置；
// 字典是候选值清单。两者合并入口（同一个页签页），但各自保持独立模型与 API。
import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Alert, Button, Card, Input, Space, Switch, Tabs, Typography, message } from 'antd'
import { apiGet, apiSend, messageOf } from '../lib/api'
import { DICT_KEYS } from '../../domain/dictionary'
import type { DictItem, DictionariesResponse } from '../../api-types'
import RulesPage from '../rules'

const KEY_LABEL: Record<string, string> = {
  damage_reason: '报损原因',
  submission_quality: '售后提报规范性',
  loss_category: '损耗类别',
}

const strip = (x: DictItem): { code: string; label: string; enabled: boolean } => ({
  code: x.code, label: x.label, enabled: x.enabled,
})

function DictCard(props: { dictKey: string; items: DictItem[]; onSaved: () => void }) {
  const [rows, setRows] = useState(props.items.map(strip))
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => { setRows(props.items.map(strip)) }, [props.items])

  const move = (i: number, delta: number): void => {
    const j = i + delta
    if (j < 0 || j >= rows.length) return
    const next = [...rows]
    ;[next[i], next[j]] = [next[j]!, next[i]!]
    setRows(next)
  }

  const save = async (): Promise<void> => {
    setSaving(true)
    setError(null)
    try {
      await apiSend(`/dictionaries/${props.dictKey}`, 'PUT', { items: rows })
      message.success('已保存')
      props.onSaved()
    } catch (e: unknown) {
      setError(messageOf(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card size="small" title={KEY_LABEL[props.dictKey] ?? props.dictKey} style={{ marginBottom: 12 }}>
      {rows.map((r, i) => (
        <div key={r.code} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
          <Input
            value={r.label}
            maxLength={50}
            style={{ width: 220 }}
            onChange={(e) => setRows(rows.map((x, idx) => (idx === i ? { ...x, label: e.target.value } : x)))}
          />
          <Switch checked={r.enabled} checkedChildren="启用" unCheckedChildren="停用"
            onChange={(v) => setRows(rows.map((x, idx) => (idx === i ? { ...x, enabled: v } : x)))} />
          <Button size="small" disabled={i === 0} onClick={() => move(i, -1)}>上移</Button>
          <Button size="small" disabled={i === rows.length - 1} onClick={() => move(i, 1)}>下移</Button>
        </div>
      ))}
      <Space style={{ marginTop: 4 }}>
        <Input
          placeholder="新增选项"
          value={draft}
          maxLength={50}
          style={{ width: 220 }}
          onChange={(e) => setDraft(e.target.value)}
          onPressEnter={() => {
            const label = draft.trim()
            if (!label) return
            setRows([...rows, { code: `new_${Date.now()}`, label, enabled: true }])
            setDraft('')
          }}
        />
        <Button
          onClick={() => {
            const label = draft.trim()
            if (!label) return
            setRows([...rows, { code: `new_${Date.now()}`, label, enabled: true }])
            setDraft('')
          }}
        >
          添加
        </Button>
      </Space>
      <Typography.Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 8 }}>
        停用不删除：被工单引用过的项，历史工单仍按原标签展示。
      </Typography.Text>
      {error ? <Alert type="error" showIcon message={error} style={{ marginTop: 8 }} /> : null}
      <div style={{ marginTop: 8 }}>
        <Button type="primary" loading={saving} onClick={() => void save()}>保存</Button>
      </div>
    </Card>
  )
}

export default function SettingsPage() {
  const [params] = useSearchParams()
  const initial = params.get('tab') === 'rules' ? 'rules' : 'dict'
  const [tab, setTab] = useState(initial)
  const [data, setData] = useState<DictionariesResponse | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try { setData(await apiGet<DictionariesResponse>('/dictionaries')) }
    catch (e: unknown) { setError(messageOf(e)) }
  }, [])

  useEffect(() => { void load() }, [load])
  useEffect(() => { setTab(params.get('tab') === 'rules' ? 'rules' : 'dict') }, [params])

  return (
    <div>
      <Tabs
        activeKey={tab}
        onChange={(k) => setTab(k)}
        items={[
          {
            key: 'dict',
            label: '字典',
            children: (
              <>
                {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
                {data ? DICT_KEYS.map((k) => (
                  <DictCard key={k} dictKey={k} items={data.dictionaries[k] ?? []} onSaved={() => void load()} />
                )) : null}
              </>
            ),
          },
          { key: 'rules', label: '规则', children: <RulesPage /> },
        ]}
      />
    </div>
  )
}
