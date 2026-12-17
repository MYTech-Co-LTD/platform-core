// employees/index.tsx — 人员：员工档案 + 注册审批 + 身份绑定（#2941）。
//
// 身份绑定**不落员工表**：它是 platform.identity_link 的派生视图。当前按公众号 openid
// （employee.open_id = identity_link.external_id）关联；企微/无 openid 的绑定进「未归属绑定」。
// 写操作仍走宿主提供的 `/identity-links/:id/*`，本页不直连 platform。
//
// 审批请求体是 `{ approveStatus }`（英文枚举，spec §5 #9：中文是展示层的事、不入库）。
//
// 编辑 / 删除（2026-12-17，#3272）：员工调店原先只有「员工自助提交变更 → 管理员审批」一条路，
// 而已登记员工在应用内进不了登记页 ⇒ 那条路从未走通。这里补后台直接改档案：
// 编辑直接生效（不进审批队列，管理员本身就是审批人）；删除是高危写，按钮按 `aftersales:delete` 显隐。
import { useCallback, useEffect, useState } from 'react'
import { useOutletContext } from 'react-router-dom'
import {
  Alert, Button, Descriptions, Drawer, Form, Input, Modal, Segmented, Space, Table, Tag, Tooltip, message,
} from 'antd'
import type { FormInstance } from 'antd'
import { apiGet, apiSend, messageOf } from '../lib/api'
import { StorePicker, useAllStores } from './StorePicker'
import { ListCard, Status } from '../lib/ui'
import type { ApproveStatus, EmployeeItem, Paged } from '../../api-types'
import type { IdentityLinkView } from '@platform/sdk'

const STATUS_LABEL: Record<ApproveStatus, string> = {
  pending: '待审批',
  approved: '已通过',
  rejected: '已驳回',
}
const STATUS_TONE: Record<ApproveStatus, 'warn' | 'ok' | 'danger'> = {
  pending: 'warn',
  approved: 'ok',
  rejected: 'danger',
}
const PROVIDER_LABEL: Record<IdentityLinkView['provider'], string> = {
  'wechat-oa': '公众号',
  wecom: '企业微信',
}
const LINK_STATUS_LABEL: Record<IdentityLinkView['status'], string> = {
  pending: '待确认',
  active: '已绑定',
  revoked: '已解绑',
  disputed: '争议中',
}
const LINK_STATUS_TONE: Record<IdentityLinkView['status'], 'warn' | 'ok' | 'muted' | 'danger'> = {
  pending: 'warn',
  active: 'ok',
  revoked: 'muted',
  disputed: 'danger',
}
const VIA_LABEL: Record<NonNullable<IdentityLinkView['boundVia']>, string> = {
  auto: '自动',
  manual: '人工',
}

/** 一次性分页拉全：员工量级不大；分页在这里只影响渲染。 */
async function fetchAllEmployees(): Promise<EmployeeItem[]> {
  const all: EmployeeItem[] = []
  for (let page = 1; page <= 100; page++) {
    const paged = await apiGet<Paged<EmployeeItem>>(`/employees?page=${page}&size=100`)
    // storeCodes 是 2026-12-17 才加的字段：万一打到旧服务端（没有这个字段）⇒ 按空集兜底，不让页面白屏
    all.push(...paged.items.map((e) => ({ ...e, storeCodes: e.storeCodes ?? [] })))
    if (all.length >= paged.total || paged.items.length === 0) break
  }
  return all
}

const CHANNELS: IdentityLinkView['provider'][] = ['wechat-oa', 'wecom']

/** 新建与编辑弹窗共用的表单形状（门店是多选：员工可能管多家店） */
interface EmployeeForm {
  name: string
  phone?: string
  storeCodes?: string[]
}

/** 行数超过这个值才开分页（console 约定：分页默认关闭，>50 行才开） */
const PAGE_SIZE = 20
const PAGINATION_THRESHOLD = 50

/**
 * 员工 → 绑定。当前直接关联只有公众号 openid；若该员工已有公众号绑定，再用它的
 * casdoorName 反查同一账户的企微绑定（账户桥的第一半）。仍无账户桥的进「未归属绑定」。
 */
function linksOf(employee: EmployeeItem, all: IdentityLinkView[]): IdentityLinkView[] {
  const direct = employee.openId
    ? all.filter((l) => l.provider === 'wechat-oa' && l.externalId === employee.openId)
    : []
  const accounts = new Set(
    direct.map((l) => l.casdoorName).filter((v): v is string => typeof v === 'string' && v !== ''),
  )
  if (accounts.size === 0) return direct
  const chained = all.filter(
    (l) => l.provider !== 'wechat-oa' && typeof l.casdoorName === 'string' && accounts.has(l.casdoorName),
  )
  return [...direct, ...chained]
}

/** 所有渠道恒列出：已绑定用渠道色，未绑定/已解绑灰色；待确认/争议保留灰色 + 文字后缀。 */
function ChannelTags(props: { rows: IdentityLinkView[]; onClick: () => void }) {
  return (
    <Space size={4} wrap onClick={props.onClick} style={{ cursor: 'pointer' }}>
      {CHANNELS.map((provider) => {
        const rows = props.rows.filter((l) => l.provider === provider)
        const active = rows.some((l) => l.status === 'active')
        const disputed = rows.some((l) => l.status === 'disputed')
        const pending = rows.some((l) => l.status === 'pending')
        const suffix = active ? '' : disputed ? ' · 争议' : pending ? ' · 待确认' : ''
        return (
          <Tag
            key={provider}
            color={active ? (provider === 'wechat-oa' ? 'blue' : 'green') : undefined}
            style={{ marginInlineEnd: 0 }}
          >
            {PROVIDER_LABEL[provider]}{suffix}
          </Tag>
        )
      })}
    </Space>
  )
}

function BindingTable(props: {
  rows: IdentityLinkView[]
  emptyText: string
  busy: number | null
  onConfirm: (row: IdentityLinkView) => void
  onRebind: (row: IdentityLinkView) => void
  onRevoke: (row: IdentityLinkView) => void
}) {
  return (
    <Table<IdentityLinkView>
      rowKey="id"
      size="small"
      dataSource={props.rows}
      pagination={false}
      locale={{ emptyText: props.emptyText }}
      columns={[
        {
          title: '渠道', dataIndex: 'provider', width: 100,
          render: (v: IdentityLinkView['provider']) => PROVIDER_LABEL[v],
        },
        { title: '外部号', dataIndex: 'externalId', width: 190 },
        { title: '账户', dataIndex: 'casdoorName', width: 140, render: (v: string | null) => v || '—' },
        { title: '手机号', dataIndex: 'phoneMasked', width: 120, render: (v: string | null) => v ?? '—' },
        {
          title: '状态', dataIndex: 'status', width: 90,
          render: (v: IdentityLinkView['status']) => (
            <Status tone={LINK_STATUS_TONE[v]}>{LINK_STATUS_LABEL[v]}</Status>
          ),
        },
        {
          title: '绑定方式', dataIndex: 'boundVia', width: 90,
          render: (v: IdentityLinkView['boundVia']) => (v === null ? '—' : VIA_LABEL[v]),
        },
        {
          title: '操作', width: 180,
          render: (_: unknown, link: IdentityLinkView) => {
            if (link.status === 'pending') {
              return (
                <>
                  <Button
                    size="small" type="primary" loading={props.busy === link.id}
                    onClick={() => props.onConfirm(link)}
                  >
                    确认
                  </Button>{' '}
                  <Button size="small" onClick={() => props.onRebind(link)}>改绑</Button>
                </>
              )
            }
            if (link.status === 'active') {
              return (
                <>
                  <Button size="small" onClick={() => props.onRebind(link)}>改绑</Button>{' '}
                  <Button
                    size="small" danger loading={props.busy === link.id}
                    onClick={() => props.onRevoke(link)}
                  >
                    解绑
                  </Button>
                </>
              )
            }
            if (link.status === 'disputed') {
              return (
                <>
                  <Button
                    size="small" type="primary" loading={props.busy === link.id}
                    onClick={() => props.onConfirm(link)}
                  >
                    恢复
                  </Button>{' '}
                  <Button size="small" onClick={() => props.onRebind(link)}>改绑</Button>
                </>
              )
            }
            return <span>—</span>
          },
        },
      ]}
    />
  )
}

export default function EmployeesPage() {
  const [employees, setEmployees] = useState<EmployeeItem[]>([])
  const [links, setLinks] = useState<IdentityLinkView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [linkError, setLinkError] = useState<string | null>(null)
  const [view, setView] = useState<'people' | 'unmatched'>('people')
  const [creating, setCreating] = useState(false)
  const [createForm] = Form.useForm<EmployeeForm>()
  const [editForm] = Form.useForm<EmployeeForm>()
  const [editing, setEditing] = useState<EmployeeItem | null>(null)
  const [keyword, setKeyword] = useState('')
  const [messageApi, contextHolder] = message.useMessage()
  const outlet = useOutletContext<{ session?: { scopes?: string[] } } | null>()
  // 入口显隐 = session.scopes；API 门卫才是真闸（两者同语义，不互相替代）
  const canDelete = (outlet?.session?.scopes ?? []).includes('aftersales:delete')
  const { stores } = useAllStores()
  const [drawer, setDrawer] = useState<EmployeeItem | null>(null)
  const [rebind, setRebind] = useState<IdentityLinkView | null>(null)
  const [target, setTarget] = useState('')
  const [busy, setBusy] = useState<number | null>(null)

  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    setLinkError(null)
    const [empResult, linkResult] = await Promise.allSettled([
      fetchAllEmployees(),
      apiGet<{ items: IdentityLinkView[] }>('/identity-links'),
    ])
    if (empResult.status === 'fulfilled') {
      setEmployees(empResult.value)
    } else {
      setEmployees([])
      setError(messageOf(empResult.reason))
    }
    // 绑定是增补面：宿主未注入 identityLinks 端口（503）时，员工档案仍必须可看。
    if (linkResult.status === 'fulfilled') {
      setLinks(linkResult.value.items)
    } else {
      setLinks([])
      setLinkError(messageOf(linkResult.reason))
    }
    setLoading(false)
  }, [])

  useEffect(() => { void reload() }, [reload])

  const approve = async (id: number, approveStatus: ApproveStatus) => {
    try {
      await apiSend(`/employees/${id}/approve`, 'POST', { approveStatus })
      await reload()
    } catch (e: unknown) {
      Modal.error({ title: '审批失败', content: messageOf(e) })
    }
  }

  /** 表单校验不过 ⇒ antd 已在行内标红，这里静默收尾（不把校验失败当异常弹窗）。 */
  const validate = async (form: FormInstance<EmployeeForm>): Promise<EmployeeForm | null> => {
    try {
      return await form.validateFields()
    } catch {
      return null
    }
  }

  const create = async () => {
    const v = await validate(createForm)
    if (v === null) return
    try {
      await apiSend('/employees', 'POST', { name: v.name, phone: v.phone ?? '', storeCodes: v.storeCodes ?? [] })
      setCreating(false)
      createForm.resetFields()
      await reload()
      messageApi.success('已新建')
    } catch (e: unknown) {
      Modal.error({ title: '新建失败', content: messageOf(e) })
    }
  }

  /** 编辑的门店初值：优先门店链全集；老数据只有主门店 ⇒ 用它兜底。 */
  const initialCodes = (r: EmployeeItem) => (r.storeCodes.length > 0 ? r.storeCodes : r.storeCode ? [r.storeCode] : [])

  const saveEdit = async () => {
    if (editing === null) return
    const v = await validate(editForm)
    if (v === null) return
    try {
      await apiSend(`/employees/${editing.id}`, 'PUT', {
        name: v.name, phone: v.phone ?? '', storeCodes: v.storeCodes ?? [],
      })
      setEditing(null)
      await reload()
      messageApi.success('已保存')
    } catch (e: unknown) {
      Modal.error({ title: '保存失败', content: messageOf(e) })
    }
  }

  // 危险动作二次确认，文案写清后果（console 约定 §5）
  const remove = (r: EmployeeItem) => {
    Modal.confirm({
      title: `删除员工「${r.name}」？`,
      content: '删除后该微信需要重新登记才能提单；已提交的工单不受影响。此操作不可恢复。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        try {
          await apiSend(`/employees/${r.id}`, 'DELETE')
          await reload()
          messageApi.success('已删除')
        } catch (e: unknown) {
          Modal.error({ title: '删除失败', content: messageOf(e) })
        }
      },
    })
  }

  const runLinkOp = async (row: IdentityLinkView, op: () => Promise<unknown>) => {
    setBusy(row.id)
    try {
      await op()
      setRebind(null)
      await reload()
    } catch (e: unknown) {
      Modal.error({ title: '操作失败', content: messageOf(e), okText: '确定' })
    } finally {
      setBusy(null)
    }
  }

  const confirmLink = (row: IdentityLinkView) =>
    runLinkOp(row, () => apiSend(`/identity-links/${row.id}/confirm`, 'POST'))
  const revokeLink = (row: IdentityLinkView) =>
    runLinkOp(row, () => apiSend(`/identity-links/${row.id}/revoke`, 'POST'))
  const submitRebind = () => {
    if (rebind === null) return
    return runLinkOp(rebind, () =>
      apiSend(`/identity-links/${rebind.id}/rebind`, 'POST', { casdoorName: target.trim() }))
  }

  const matchedIds = new Set<number>()
  for (const e of employees) for (const l of linksOf(e, links)) matchedIds.add(l.id)
  const unmatched = links.filter((l) => !matchedIds.has(l.id))
  const drawerLinks = drawer === null ? [] : linksOf(drawer, links)

  // 关键词筛选（姓名 / 手机 / 门店名或编码）：花名册迁移后人员有 630+ 行，纯前端过滤足够
  const storeName = (code: string) => stores.find((x) => x.code === code)?.name ?? code
  const kw = keyword.trim().toLowerCase()
  const filtered = kw === ''
    ? employees
    : employees.filter((e) => {
        const codes = e.storeCodes.length > 0 ? e.storeCodes : e.storeCode ? [e.storeCode] : []
        return e.name.toLowerCase().includes(kw)
          || (e.phone ?? '').toLowerCase().includes(kw)
          || codes.some((c) => c.toLowerCase().includes(kw) || storeName(c).toLowerCase().includes(kw))
      })

  return (
    <ListCard>
      <Space wrap style={{ marginBottom: 12 }}>
        <Segmented
          value={view}
          onChange={(v) => setView(v as 'people' | 'unmatched')}
          options={[
            { value: 'people', label: `人员档案（${employees.length}）` },
            { value: 'unmatched', label: `未归属绑定（${unmatched.length}）` },
          ]}
        />
        {view === 'people' ? (
          <>
            <Input
              allowClear
              placeholder="搜索姓名 / 手机号 / 门店"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              style={{ width: 240 }}
            />
            <Button type="primary" onClick={() => setCreating(true)}>新建员工</Button>
          </>
        ) : null}
      </Space>

      {error ? <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} /> : null}
      {linkError !== null ? (
        <Alert
          type="warning" showIcon style={{ marginBottom: 12 }}
          message="身份绑定数据暂不可用，人员档案仍可查看。"
        />
      ) : null}

      {view === 'people' ? (
        <Table<EmployeeItem>
          rowKey="id"
          size="small"
          dataSource={filtered}
          loading={loading}
          pagination={filtered.length > PAGINATION_THRESHOLD ? { pageSize: PAGE_SIZE, showSizeChanger: false } : false}
          locale={{
            // 空态与「搜索无结果」说不同的话（console 约定 §3）
            emptyText: kw !== '' && employees.length > 0
              ? `没有匹配「${keyword.trim()}」的员工`
              : '还没有员工档案。员工在公众号登记并审批通过后会出现在这里。',
          }}
          columns={[
            { title: '姓名', dataIndex: 'name' },
            { title: '手机号', dataIndex: 'phone', width: 140 },
            {
              // 显示全部门店（移动端按这个集合决定能提哪些店）；名字解析不到时退回编码
              title: '门店', width: 220,
              render: (_: unknown, r: EmployeeItem) => {
                const codes = r.storeCodes.length > 0 ? r.storeCodes : r.storeCode ? [r.storeCode] : []
                if (codes.length === 0) return '—'
                const firstName = stores.find((x) => x.code === codes[0])?.name
                return (
                  <span>
                    {firstName ?? codes[0]}
                    {codes.length > 1 ? (
                      <Tooltip title={codes.map(storeName).join('、')}>
                        <span style={{ color: '#6B7280' }}> 等 {codes.length} 家</span>
                      </Tooltip>
                    ) : null}
                  </span>
                )
              },
            },
            {
              title: '身份绑定', width: 260,
              render: (_: unknown, r: EmployeeItem) => {
                if (linkError !== null) return <Status tone="muted">绑定信息不可用</Status>
                return (
                  <ChannelTags rows={linksOf(r, links)} onClick={() => setDrawer(r)} />
                )
              },
            },
            {
              title: '审批状态', dataIndex: 'approveStatus', width: 110,
              render: (v: ApproveStatus) => (
                <Status tone={STATUS_TONE[v] ?? 'muted'}>{STATUS_LABEL[v] ?? v}</Status>
              ),
            },
            {
              title: '操作', width: 190,
              render: (_: unknown, r: EmployeeItem) => (
                <Space size={4}>
                  {r.approveStatus === 'pending' ? (
                    <>
                      <Button size="small" type="primary" onClick={() => void approve(r.id, 'approved')}>
                        通过
                      </Button>
                      <Button size="small" danger onClick={() => void approve(r.id, 'rejected')}>
                        驳回
                      </Button>
                    </>
                  ) : null}
                  <Button size="small" onClick={() => setEditing(r)}>编辑</Button>
                  {canDelete ? (
                    <Button size="small" danger onClick={() => remove(r)}>删除</Button>
                  ) : null}
                </Space>
              ),
            },
          ]}
        />
      ) : (
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Alert
            type="info" showIcon
            message="按公众号 openid 关联员工；企业微信/无 openid 的绑定会出现在这里。"
          />
          <BindingTable
            rows={unmatched}
            emptyText="没有未归属绑定。"
            busy={busy}
            onConfirm={(r) => void confirmLink(r)}
            onRebind={(r) => { setTarget(''); setRebind(r) }}
            onRevoke={(r) => void revokeLink(r)}
          />
        </Space>
      )}

      <Modal
        title="新建员工"
        open={creating}
        onCancel={() => setCreating(false)}
        onOk={() => void create()}
        okText="确定"
        cancelText="取消"
      >
        <Form form={createForm} layout="vertical">
          <Form.Item name="name" label="姓名" rules={[{ required: true, max: 200 }]}>
            <Input />
          </Form.Item>
          <Form.Item name="phone" label="手机号" rules={[{ max: 50 }]}>
            <Input />
          </Form.Item>
          {/* 门店编码是 data.dim_branch 的自然键；给了就同步落门店链（移动端读的是门店链） */}
          <Form.Item name="storeCodes" label="门店（可选）">
            <StorePicker stores={stores} />
          </Form.Item>
        </Form>
      </Modal>

      {/* 编辑：`key` 随目标员工变 ⇒ 表单按新 initialValues 重新挂载，不用命令式 setFieldsValue */}
      <Modal
        title={editing ? `编辑 ${editing.name}` : '编辑员工'}
        open={editing !== null}
        onCancel={() => setEditing(null)}
        onOk={() => void saveEdit()}
        okText="保存"
        cancelText="取消"
      >
        {editing ? (
          <Form
            key={editing.id}
            form={editForm}
            layout="vertical"
            initialValues={{ name: editing.name, phone: editing.phone || undefined, storeCodes: initialCodes(editing) }}
          >
            <Form.Item name="name" label="姓名" rules={[{ required: true, whitespace: true, max: 200, message: '请输入姓名' }]}>
              <Input />
            </Form.Item>
            <Form.Item name="phone" label="手机号" rules={[{ max: 50 }]}>
              <Input />
            </Form.Item>
            {/* 至少一家：没有门店的已登记员工，在手机上哪家店都不能提单 */}
            <Form.Item name="storeCodes" label="门店" rules={[{ required: true, type: 'array', min: 1, message: '至少选择一家门店' }]}>
              <StorePicker stores={stores} />
            </Form.Item>
          </Form>
        ) : null}
      </Modal>

      {contextHolder}

      <Drawer
        open={drawer !== null}
        title={drawer ? `${drawer.name} · 身份绑定` : '身份绑定'}
        width={760}
        onClose={() => setDrawer(null)}
      >
        {drawer ? (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Descriptions
              size="small" column={2}
              items={[
                { key: 'name', label: '姓名', children: drawer.name },
                { key: 'phone', label: '手机号', children: drawer.phone || '—' },
                { key: 'store', label: '门店编码', children: drawer.storeCode || '—' },
                {
                  key: 'approve', label: '审批状态',
                  children: <Status tone={STATUS_TONE[drawer.approveStatus]}>{STATUS_LABEL[drawer.approveStatus]}</Status>,
                },
                { key: 'openid', label: '公众号 openid', children: drawer.openId || '—' },
              ]}
            />
            <BindingTable
              rows={drawerLinks}
              emptyText="该员工还没有身份绑定。"
              busy={busy}
              onConfirm={(r) => void confirmLink(r)}
              onRebind={(r) => { setTarget(''); setRebind(r) }}
              onRevoke={(r) => void revokeLink(r)}
            />
          </Space>
        ) : null}
      </Drawer>

      <Modal
        title={rebind === null ? '' : `改绑外部号 ${rebind.externalId}`}
        open={rebind !== null}
        onOk={() => void submitRebind()}
        onCancel={() => setRebind(null)}
        okText="确定"
        cancelText="取消"
      >
        <Input
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          placeholder="Casdoor 账户名"
        />
      </Modal>
    </ListCard>
  )
}
