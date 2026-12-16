// MonitorModal.tsx — 报表页「给这个面板挂监控」入口（Wave 7 V1，spec §2/§15）。
//
// V1 只做**影子期**：创建后 dry_run=true，只求值落台账、不发送；开闸（dry_run=false）
// 走管理面 PATCH（本波不在页面上开放一键开闸——影子期是硬门，spec §7）。
// 收件人 V1 只收用户名（逗号分隔）：部门收件人需要组织同步到位，先用最小面打通链路。
import { useState } from 'react'
import { Alert, Button, Input, InputNumber, Modal, Select, Space, Typography, message } from 'antd'

/**
 * 面板 → 维度键（分组 / 范围的可选项）。面板类型在这里只当作结构看：
 * 层级表的维度在各层 `levels[].dims` 里，其它面板在 `dims`。
 */
export function dimsOfPanel(panel: unknown): string[] {
  if (panel === null || typeof panel !== 'object') return []
  const out: string[] = []
  const p = panel as { dims?: unknown; levels?: unknown }
  if (Array.isArray(p.dims)) for (const d of p.dims) if (typeof d === 'string') out.push(d)
  if (Array.isArray(p.levels)) {
    for (const lv of p.levels) {
      const dims = (lv as { dims?: unknown } | null)?.dims
      if (Array.isArray(dims)) for (const d of dims) if (typeof d === 'string') out.push(d)
    }
  }
  return [...new Set(out)]
}

export interface MonitorButtonProps {
  reportId: string
  panelIndex: number
  panelTitle: string
  /** 多度量面板的列（没有 = 单指标面板，不需要选列）。 */
  measures?: ReadonlyArray<{ metricId: string; label?: string }>
  /** 面板已声明的维度（分组 / 范围的可选项，服务端还会按指标粒度再验一次）。 */
  dims?: readonly string[]
}

const CADENCE_OPTIONS = [
  { value: 300, label: '5 分钟' },
  { value: 600, label: '10 分钟' },
  { value: 1800, label: '30 分钟' },
  { value: 3600, label: '1 小时' },
  { value: 21600, label: '6 小时' },
]

/** 受控的挂监控弹窗：`open` / `onClose` 由调用方管（页头「更多」菜单用它，P4-1）。 */
export interface MonitorModalProps extends MonitorButtonProps {
  open: boolean
  onClose: () => void
}

export function MonitorButton(props: MonitorButtonProps) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button size="small" onClick={() => setOpen(true)}>挂监控</Button>
      <MonitorModal {...props} open={open} onClose={() => setOpen(false)} />
    </>
  )
}

export function MonitorModal({ reportId, panelIndex, panelTitle, measures, dims, open, onClose }: MonitorModalProps) {
  const [name, setName] = useState(`${panelTitle}监控`)
  const [measureMetricId, setMeasureMetricId] = useState<string | null>(null)
  const [groupBy, setGroupBy] = useState<string | null>(null)
  const [filterRows, setFilterRows] = useState<Array<{ key: string; value: string }>>([])
  const [verdict, setVerdict] = useState<'missing' | 'stale' | 'threshold'>('missing')
  const [op, setOp] = useState<'gt' | 'gte' | 'lt' | 'lte' | 'eq'>('gt')
  const [thresholdValue, setThresholdValue] = useState<number>(0)
  const [windowDays, setWindowDays] = useState(1)
  const [cadenceSecs, setCadenceSecs] = useState(3600)
  const [minBreach, setMinBreach] = useState(1)
  const [recipients, setRecipients] = useState('')
  const [saving, setSaving] = useState(false)
  // antd 6：静态 message 不是持有者，走 useMessage + 就地 holder。
  const [messageApi, ctx] = message.useMessage()

  const reset = () => {
    setName(`${panelTitle}监控`)
    setMeasureMetricId(null)
    setGroupBy(null)
    setFilterRows([])
    setVerdict('missing')
    setOp('gt')
    setThresholdValue(0)
    setWindowDays(1)
    setCadenceSecs(3600)
    setMinBreach(1)
    setRecipients('')
  }

  const submit = async () => {
    const refs = recipients.split(/[,，\s]+/).map((x) => x.trim()).filter((x) => x !== '')
    if (refs.length === 0) {
      messageApi.error('至少填一个收件人（用户名，逗号分隔）')
      return
    }
    setSaving(true)
    try {
      const filters: Record<string, string> = {}
      for (const row of filterRows) {
        const k = row.key.trim()
        const v = row.value.trim()
        if (k === '' || v === '') continue
        filters[k] = v
      }
      const res = await fetch('/api/modules/data/monitors', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name,
          targetKind: 'report_panel',
          reportId,
          panelIndex,
          ...(measureMetricId === null ? {} : { measureMetricId }),
          ...(groupBy === null ? {} : { groupBy }),
          ...(Object.keys(filters).length === 0 ? {} : { filters }),
          verdict,
          ...(verdict === 'threshold' ? { operator: op, threshold: thresholdValue } : {}),
          windowDays,
          cadenceSecs,
          minBreachEvals: minBreach,
          recipients: refs.map((ref) => ({ kind: 'user', ref })),
        }),
      })
      const body = (await res.json().catch(() => ({}))) as { error?: string; detail?: string }
      if (!res.ok) {
        messageApi.error(`创建失败：${body.error === 'MONITOR_METRIC_NOT_ADDITIVE' ? '该指标不可加，暂不支持阈值' : (body.error ?? res.status)}${body.detail ? `（${body.detail}）` : ''}`)
        return
      }
      messageApi.success('已创建（影子期：先只记录、不发送）')
      onClose()
      reset()
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      {ctx}
      <Modal
        open={open}
        title={`给「${panelTitle}」挂监控`}
        onCancel={onClose}
        onOk={submit}
        okText="创建"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            title="默认影子期：只记录判定结果，确认误报可接受后再开启发送。"
          />
          <div>
            <Typography.Text>名称</Typography.Text>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
          </div>
          {measures !== undefined && measures.length > 1 ? (
            <div>
              <Typography.Text>监控哪一列</Typography.Text>
              <Select
                value={measureMetricId ?? measures[0]!.metricId}
                onChange={setMeasureMetricId}
                style={{ width: 220 }}
                options={measures.map((m) => ({ value: m.metricId, label: m.label ?? m.metricId }))}
              />
            </div>
          ) : null}
          <Space size={12} wrap>
            <div>
              <Typography.Text>判据</Typography.Text>
              <Select
                value={verdict}
                onChange={setVerdict}
                style={{ width: 160 }}
                options={[
                  { value: 'missing', label: '窗口内没有数据' },
                  { value: 'stale', label: '数据水位过期' },
                  { value: 'threshold', label: '阈值越界（仅可加指标）' },
                ]}
              />
            </div>
            {verdict === 'threshold' ? (
              <Space size={8}>
                <Select
                  value={op}
                  onChange={setOp}
                  style={{ width: 90 }}
                  options={[
                    { value: 'gt', label: '>' }, { value: 'gte', label: '>=' },
                    { value: 'lt', label: '<' }, { value: 'lte', label: '<=' },
                    { value: 'eq', label: '=' },
                  ]}
                />
                <InputNumber value={thresholdValue} onChange={(v) => setThresholdValue(v ?? 0)} />
              </Space>
            ) : null}
            {verdict === 'threshold' ? (
              <div>
                <Typography.Text>分组（逐组判定）</Typography.Text>
                <Select
                  allowClear
                  placeholder="不分组：整面板一个阈值"
                  value={groupBy}
                  onChange={(v) => setGroupBy(v ?? null)}
                  style={{ width: 200 }}
                  options={(dims ?? []).map((d) => ({ value: d, label: d }))}
                />
              </div>
            ) : null}
            <div>
              <Typography.Text>窗口（天）</Typography.Text>
              <InputNumber min={1} max={30} value={windowDays} onChange={(v) => setWindowDays(v ?? 1)} />
            </div>
            <div>
              <Typography.Text>连续</Typography.Text>
              <InputNumber min={1} max={10} value={minBreach} onChange={(v) => setMinBreach(v ?? 1)} />
              <Typography.Text type="secondary"> 次越界才触发</Typography.Text>
            </div>
            <div>
              <Typography.Text>检查周期</Typography.Text>
              <Select value={cadenceSecs} onChange={setCadenceSecs} style={{ width: 120 }} options={CADENCE_OPTIONS} />
            </div>
          </Space>
          <div>
            <Typography.Text>数据范围（可选，键=值）</Typography.Text>
            <Space direction="vertical" size={6} style={{ width: '100%' }}>
              {filterRows.map((row, idx) => (
                <Space key={idx} size={6}>
                  <Input
                    placeholder="参数键，如 branch_num"
                    value={row.key}
                    style={{ width: 180 }}
                    onChange={(e) => setFilterRows(filterRows.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)))}
                  />
                  <Input
                    placeholder="值，如 142"
                    value={row.value}
                    style={{ width: 180 }}
                    onChange={(e) => setFilterRows(filterRows.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)))}
                  />
                  <Button size="small" onClick={() => setFilterRows(filterRows.filter((_, i) => i !== idx))}>删</Button>
                </Space>
              ))}
              <Button size="small" onClick={() => setFilterRows([...filterRows, { key: '', value: '' }])}>加范围</Button>
            </Space>
          </div>
          <div>
            <Typography.Text>收件人（用户名，逗号分隔）</Typography.Text>
            <Input value={recipients} onChange={(e) => setRecipients(e.target.value)} placeholder="例如 alice, bob" />
          </div>
        </Space>
      </Modal>
    </>
  )
}
