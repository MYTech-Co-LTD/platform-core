// console/index.tsx — 目标 console（只读方案/期 + 新建期；spec 2026-12-04）。
//
// 页面只调 goals API：报表绑定用期上的 report_id（由 goal-period-report.mjs 回写），
// 不按标题解析、不拉 data 模块的报表清单。写面只有 POST /periods。
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert, Button, Card, DatePicker, Form, Modal, Select, Space, Spin, Table, Tag, Tooltip, Typography, message,
} from 'antd'
import dayjs, { type Dayjs } from 'dayjs'
import { Link, useOutletContext } from 'react-router-dom'
import { apiGet, apiSend, messageOf, type GoalPeriod, type GoalScheme } from './api'

interface ConsoleContext { session: { scopes: string[] } }

const DIM_LABELS: Record<string, string> = { branch_num: '门店', system_book: '账套' }
const dimsLabel = (dims: string[]): string => dims.map((d) => DIM_LABELS[d] ?? d).join(' / ')

const STATUS: Record<GoalScheme['status'], { text: string; color: string }> = {
  draft: { text: '草稿', color: 'default' },
  published: { text: '已发布', color: 'green' },
  retired: { text: '已退役', color: 'default' },
}

export default function GoalsConsolePage() {
  const { session } = useOutletContext<ConsoleContext>()
  const canManage = session.scopes.includes('goals:manage')
  const canViewForm = session.scopes.includes('forms:view')
  const canViewReport = session.scopes.includes('data:query')

  const [schemes, setSchemes] = useState<GoalScheme[] | null>(null)
  const [periods, setPeriods] = useState<GoalPeriod[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [created, setCreated] = useState<{ schemeKey: string; period: string } | null>(null)
  const [open, setOpen] = useState(false)
  const [schemeKey, setSchemeKey] = useState<string | undefined>()
  const [month, setMonth] = useState<Dayjs>(() => dayjs().add(1, 'month'))
  const [submitting, setSubmitting] = useState(false)

  const published = useMemo(() => (schemes ?? []).filter((s) => s.status === 'published'), [schemes])
  const byKey = useMemo(() => new Map((schemes ?? []).map((s) => [s.key, s])), [schemes])

  const load = useCallback(async () => {
    setError(null)
    try {
      const [s, p] = await Promise.all([
        apiGet<{ schemes: GoalScheme[] }>('/schemes'),
        apiGet<{ periods: GoalPeriod[] }>('/periods'),
      ])
      setSchemes(s.schemes)
      setPeriods(p.periods)
    } catch (e) {
      setError(messageOf(e))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const openCreate = (): void => {
    setSchemeKey(published[0]?.key)
    setMonth(dayjs().add(1, 'month'))
    setOpen(true)
  }

  const submit = async (): Promise<void> => {
    if (schemeKey === undefined) return
    setSubmitting(true)
    try {
      const period = month.format('YYYY-MM')
      await apiSend('/periods', 'POST', { schemeKey, period })
      setOpen(false)
      await load()
      setCreated({ schemeKey, period })
      message.success('已新建目标期')
    } catch (e) {
      message.error(messageOf(e))
    } finally {
      setSubmitting(false)
    }
  }

  if (error !== null && schemes === null) {
    return (
      <Alert
        type="error" showIcon message="目标数据加载失败" description={error}
        action={<Button size="small" onClick={() => void load()}>重试</Button>}
      />
    )
  }
  if (schemes === null || periods === null) return <Spin style={{ display: 'block', padding: 64 }} />

  const schemeColumns = [
    { title: '名称', dataIndex: 'label' },
    { title: '维度', render: (_: unknown, r: GoalScheme) => dimsLabel(r.dimensions) },
    { title: '目标来源', render: (_: unknown, r: GoalScheme) => r.targetSource.formDef },
    { title: '实际指标', render: (_: unknown, r: GoalScheme) => Object.keys(r.actuals).join('、') || '—' },
    {
      title: '状态',
      render: (_: unknown, r: GoalScheme) => <Tag color={STATUS[r.status].color}>{STATUS[r.status].text}</Tag>,
    },
    { title: '更新时间', render: (_: unknown, r: GoalScheme) => r.updatedAt.slice(0, 10) },
  ]

  const periodColumns = [
    { title: '方案', render: (_: unknown, r: GoalPeriod) => byKey.get(r.schemeKey)?.label ?? r.schemeKey },
    { title: '期', dataIndex: 'period' },
    { title: '状态', render: (_: unknown, r: GoalPeriod) => (r.state === 'open' ? '进行中' : '已结束') },
    {
      title: '操作',
      width: 190,
      render: (_: unknown, r: GoalPeriod) => {
        const formDef = byKey.get(r.schemeKey)?.targetSource.formDef
        return (
          <Space size={4}>
            {formDef === undefined || !canViewForm ? (
              <Tooltip title={canViewForm ? '方案未绑定表单' : '没有表单查看权限'}>
                <Button type="link" size="small" disabled>填报</Button>
              </Tooltip>
            ) : (
              <Link to={`/console/forms/fill/${encodeURIComponent(formDef)}`}>填报</Link>
            )}
            {r.reportId === null ? (
              <Tooltip title="报表由每天 01:50 的任务生成">
                <Button type="link" size="small" disabled>报表未生成</Button>
              </Tooltip>
            ) : !canViewReport ? (
              <Tooltip title="没有报表查看权限">
                <Button type="link" size="small" disabled>查看报表</Button>
              </Tooltip>
            ) : (
              <Button type="link" size="small" href={`/r/${r.reportId}`} target="_blank" rel="noreferrer">
                查看报表
              </Button>
            )}
          </Space>
        )
      },
    },
  ]

  const createdScheme = created === null ? undefined : byKey.get(created.schemeKey)

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {created !== null && createdScheme !== undefined && canViewForm && (
        <Alert
          type="success" showIcon closable onClose={() => setCreated(null)}
          message={`${created.period} 期已开。开期只是登记周期，目标值需要去表单填报。`}
          action={(
            <Link to={`/console/forms/fill/${encodeURIComponent(createdScheme.targetSource.formDef)}`}>
              去填报
            </Link>
          )}
        />
      )}
      <Card size="small" title="目标方案">
        <Table<GoalScheme>
          size="small" rowKey="key" pagination={false}
          dataSource={schemes} columns={schemeColumns}
          locale={{ emptyText: '还没有目标方案。目标方案由平台接入，新方案需要走平台扩展。' }}
        />
      </Card>
      <Card
        size="small" title="目标期"
        extra={canManage && (
          <Button type="primary" disabled={published.length === 0} onClick={openCreate}>新建期</Button>
        )}
      >
        <Table<GoalPeriod>
          size="small" rowKey={(r) => `${r.schemeKey}/${r.period}`}
          pagination={false} scroll={{ x: 640 }}
          dataSource={periods} columns={periodColumns}
          locale={{ emptyText: '还没有目标期。点右上角「新建期」开第一个月。' }}
        />
      </Card>
      <Modal
        title="新建期" open={open} onCancel={() => setOpen(false)} onOk={() => void submit()}
        confirmLoading={submitting} okText="确定" cancelText="取消"
      >
        <Form layout="vertical">
          <Form.Item label="方案" required>
            <Select
              value={schemeKey} onChange={setSchemeKey}
              options={published.map((s) => ({ value: s.key, label: s.label }))}
              placeholder="选择一个已发布的方案"
            />
          </Form.Item>
          <Form.Item label="期" required>
            <DatePicker
              picker="month" value={month} allowClear={false}
              onChange={(v) => { if (v !== null) setMonth(v) }}
            />
          </Form.Item>
          {month.isBefore(dayjs(), 'month') && (
            <Alert type="info" showIcon message="将补开历史期，不会自动补目标值。" style={{ marginBottom: 12 }} />
          )}
          <Typography.Text type="secondary">开期只是登记周期；目标值要去表单填报。</Typography.Text>
        </Form>
      </Modal>
    </Space>
  )
}
