// routes-v2.test.ts — v2 端点（规则/投递/外部 emit/收件箱）
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { Hono } from 'hono'
import { REQUESTER_CHANNEL, declaredScopeGate } from '@platform/sdk'
import { Pool } from 'pg'
import type {
  ChannelAddressResolver, Identity, NotificationEventDecl, RequesterVars,
} from '@platform/sdk'
import notifyV2 from './index'
import { audit, ensureServiceNamespace, upsertEventDecl } from './storage'
import { applyMigrations, buildTestApp, makeIdentity } from './test-util'

const url = process.env.DATABASE_URL
const describePg = url ? describe : describe.skip
const ORG = 'org-routes2'

const decl: NotificationEventDecl = {
  key: 'm.a.b',
  title: 't',
  payload: { u: { type: 'user', required: true }, link: { type: 'url', required: true } },
  recipients: { approver: { kind: 'field', field: 'u' } },
}
const events = {
  get: (k: string) => (k === 'm.a.b' ? decl : undefined),
  list: () => [decl],
}
const addresses: ChannelAddressResolver = {
  resolve: async ({ provider, casdoorName }) =>
    provider === 'wecom_chat' ? `wecom-${casdoorName}` : casdoorName,
}

describePg('routes v2', () => {
  let pool: Pool
  let app: ReturnType<typeof buildTestApp>

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applyMigrations(pool)
    app = buildTestApp(
      notifyV2,
      makeIdentity({
        orgId: ORG, userId: 'u1',
        scopes: ['notify:view', 'notify:inbox', 'notify:manage', 'notify:publish', 'notify:emit'],
      }),
      { pool, events, addresses },
    )
  })
  afterAll(async () => {
    await cleanup()
    delete process.env.WECOM_BRIDGE_URL__X
    await pool.end()
  })
  beforeEach(async () => {
    await cleanup()
    // 通道「已配置」= secret_refs 指向的 env 键在本进程可见（2026-10-31 起未配置的通道
    // 不再算可送达）。测试壳里把它点上，否则每个用例都会落 blocked=no_channel。
    process.env.WECOM_BRIDGE_URL__X = 'http://bridge.test/send'
    await pool.query(
      `insert into notify.channel(org,id,provider,enabled,config,secret_refs,created_by)
       values ($1,'wecom_default','wecom_chat',true,'{}','{"bridge_url":"WECOM_BRIDGE_URL__X"}','u')`, [ORG])
    await pool.query(
      `insert into notify.template(org,key,name,event_key,status,origin,published_revision,created_by)
       values ($1,'t1','T','m.a.b','published','tenant',1,'u')`, [ORG])
    await pool.query(
      `insert into notify.template_revision(org,key,revision,contents,body_hash,review_status,created_by)
       values ($1,'t1',1,'{"wecom_chat":{"text":"hi"}}','h1','approved','u')`, [ORG])
  })

  async function cleanup() {
    await pool.query('delete from notify.approval where org=$1', [ORG])
    await pool.query('delete from notify.event_decl where org=$1', [ORG])
    await pool.query('delete from notify.rule where org=$1', [ORG])
    await pool.query('delete from notify.event where org=$1', [ORG])
    await pool.query('delete from notify.inbox where org=$1', [ORG])
    await pool.query('delete from notify.template_revision where org=$1', [ORG])
    await pool.query('delete from notify.template where org=$1', [ORG])
    await pool.query('delete from notify.agent_namespace where org=$1', [ORG])
    await pool.query('delete from notify.channel where org=$1', [ORG])
    await pool.query('delete from notify.delivery where org=$1', [ORG])
    await pool.query('delete from notify.audit where org=$1', [ORG])
  }

  const post = (path: string, body: unknown) => app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const patch = (path: string, body: unknown) => app.request(path, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

  async function setupAgent(ns = 'agent_a') {
    await pool.query(
      `insert into notify.channel(org,id,provider,enabled,config,secret_refs,created_by)
       values ($1,'inapp_default','in_app',true,'{}','{}','u')
       on conflict (org,id) do nothing`, [ORG])
    await post('/agent/namespaces', { namespace: ns })
    await post('/agent/events', {
      key: `ext.${ns}.daily`, title: 'D',
      payload: { user: { type: 'user', required: true } },
      recipients: { assignee: { kind: 'field', field: 'user' } },
    })
    await post('/agent/templates', {
      namespace: ns, key: `${ns}_daily`, name: 'D',
      eventKey: `ext.${ns}.daily`,
      contents: { in_app: { title: 'Hi', body: 'B' } }, publish: true,
    })
  }

  it('规则：合法创建、列表、启停、删除', async () => {
    const created = await post('/rules', {
      eventKey: 'm.a.b', recipientKey: 'approver', templateKey: 't1',
      channels: ['wecom_default'],
    })
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }

    const list = await app.request('/rules')
    expect(((await list.json()) as { rules: unknown[] }).rules).toHaveLength(1)

    const off = await app.request(`/rules/${encodeURIComponent(id)}/enabled`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(off.status).toBe(200)

    const del = await app.request(`/rules/${encodeURIComponent(id)}`, { method: 'DELETE' })
    expect(del.status).toBe(200)

    // N0.4：三条写操作都必须落审计
    const auditRows = await pool.query(
      `select action from notify.audit
        where org=$1 and target=$2 and action like 'rule.%' order by id`, [ORG, id])
    expect(auditRows.rows.map((r) => r.action)).toEqual([
      'rule.upsert', 'rule.enabled', 'rule.delete',
    ])
  })

  it('规则：系统预留 id（derived:/manual:）不可被客户端覆盖', async () => {
    const res = await post('/rules', {
      id: 'derived:aftersales:m.a.b:*',
      eventKey: 'm.a.b', recipientKey: 'approver', templateKey: 't1',
      channels: ['wecom_default'],
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'RULE_ID_RESERVED' })
  })

  it('POST /rules 的 audit detail 含完整 snapshot；PUT enabled 也带快照', async () => {
    const created = await app.request('/rules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        eventKey: 'm.a.b', scope: '*', recipientKey: 'approver',
        templateKey: 't1', channels: ['wecom_default'], cooldownMinutes: 5,
      }),
    })
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }
    const up = await pool.query(
      "select detail from notify.audit where org=$1 and target=$2 and action='rule.upsert' order by id desc limit 1",
      [ORG, id])
    expect(up.rows).toHaveLength(1)
    const full = {
      id, enabled: true, eventKey: 'm.a.b', scope: '*', recipientKey: 'approver',
      recipientLiteral: null, recipientDepts: null, templateKey: 't1',
      channels: ['wecom_default'], cooldownMinutes: 5, origin: 'manual', ownerNamespace: null,
    }
    expect(up.rows[0].detail.snapshot).toEqual(full)

    const toggled = await app.request(`/rules/${encodeURIComponent(id)}/enabled`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(toggled.status).toBe(200)
    const en = await pool.query(
      "select detail from notify.audit where org=$1 and target=$2 and action='rule.enabled' order by id desc limit 1",
      [ORG, id])
    expect(en.rows).toHaveLength(1)
    expect(en.rows[0].detail.snapshot).toEqual({ ...full, enabled: false })
  })

  it('history 列出快照；restore 按快照恢复并写 rule.restore', async () => {
    const created = await app.request('/rules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        eventKey: 'm.a.b', recipientKey: 'approver', templateKey: 't1',
        channels: ['wecom_default'], cooldownMinutes: 5,
      }),
    })
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }
    const updated = await app.request('/rules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id, eventKey: 'm.a.b', recipientKey: 'approver', templateKey: 't1',
        channels: ['wecom_default'],
      }),
    })
    expect(updated.status).toBe(201)

    const hist = await app.request(`/rules/${encodeURIComponent(id)}/history`)
    expect(hist.status).toBe(200)
    const { history } = await hist.json() as { history: Array<Record<string, unknown>> }
    expect(history.length).toBeGreaterThanOrEqual(2)
    const first = history.find(
      (h) => (h.snapshot as { cooldownMinutes?: unknown } | null)?.cooldownMinutes === 5)!
    expect(first.complete).toBe(true)

    const restored = await app.request(`/rules/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auditId: first.auditId }),
    })
    expect(restored.status).toBe(200)
    const row = await pool.query(
      'select cooldown_minutes from notify.rule where org=$1 and id=$2', [ORG, id])
    expect(row.rows[0].cooldown_minutes).toBe(5)
    const a = await pool.query(
      "select detail from notify.audit where org=$1 and target=$2 and action='rule.restore'", [ORG, id])
    expect(a.rows).toHaveLength(1)
    expect(a.rows[0].detail).toMatchObject({ restoredFrom: first.auditId })
  })

  it('restore 负例：不存在 404、reserved id 409、无快照 409', async () => {
    const missing = await app.request('/rules/rule:nope/restore', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auditId: 1 }),
    })
    expect(missing.status).toBe(404)

    const reserved = await app.request('/rules/derived:notify:x/restore', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auditId: 1 }),
    })
    expect(reserved.status).toBe(409)

    await audit(pool, ORG, 'u1', 'rule.enabled', 'rule:legacy', { enabled: true })
    const legacyId = Number((await pool.query(
      "select id from notify.audit where org=$1 and target='rule:legacy' order by id desc limit 1", [ORG])).rows[0].id)
    await pool.query(
      `insert into notify.rule(org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by)
       values ($1,'rule:legacy',true,'m.a.b','*','approver','t1','{wecom_default}','manual','u')`, [ORG])
    const legacy = await app.request('/rules/rule:legacy/restore', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auditId: legacyId }),
    })
    expect(legacy.status).toBe(409)
  })

  it('restore 按当下环境重新校验：快照里的模板已不存在 ⇒ 409 RULE_RESTORE_INVALID', async () => {
    const created = await post('/rules', {
      eventKey: 'm.a.b', recipientKey: 'approver', templateKey: 't1',
      channels: ['wecom_default'],
    })
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }
    await audit(pool, ORG, 'u1', 'rule.upsert', id, {
      snapshot: {
        id, enabled: true, eventKey: 'm.a.b', scope: '*', recipientKey: 'approver',
        recipientLiteral: null, recipientDepts: null, templateKey: 'ghost',
        channels: ['wecom_default'], cooldownMinutes: null, origin: 'manual',
        ownerNamespace: null,
      },
    })
    const ghostId = Number((await pool.query(
      "select id from notify.audit where org=$1 and target=$2 and action='rule.upsert' order by id desc limit 1",
      [ORG, id])).rows[0].id)
    const res = await app.request(`/rules/${encodeURIComponent(id)}/restore`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auditId: ghostId }),
    })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'RULE_RESTORE_INVALID', issues: ['RULE_TEMPLATE_UNKNOWN'] })
  })

  it('restore：auditId 非安全正整数 ⇒ 400', async () => {
    const res = await app.request('/rules/rule:nope/restore', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auditId: 1.5 }),
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'RULE_INVALID_BODY' })
  })

  it('规则：未知事件 / 未知收件人 / 未发布模板 ⇒ 400', async () => {
    expect((await post('/rules', {
      eventKey: 'm.x.y', recipientKey: 'approver', templateKey: 't1', channels: ['wecom_default'],
    })).status).toBe(400)

    expect((await post('/rules', {
      eventKey: 'm.a.b', recipientKey: 'nope', templateKey: 't1', channels: ['wecom_default'],
    })).status).toBe(400)

    expect((await post('/rules', {
      eventKey: 'm.a.b', recipientKey: 'approver', templateKey: 'nope', channels: ['wecom_default'],
    })).status).toBe(400)
  })

  it('外部 emit：202 + 幂等 + 非法 payload 400', async () => {
    const ok = await post('/emit', {
      eventId: 'e1', eventKey: 'm.a.b', payload: { u: 'u1', link: 'https://x' },
    })
    expect(ok.status).toBe(202)
    expect(await ok.json()).toEqual({ accepted: true })

    const dup = await post('/emit', {
      eventId: 'e1', eventKey: 'm.a.b', payload: { u: 'u1', link: 'https://x' },
    })
    expect(await dup.json()).toEqual({ accepted: false, reason: 'duplicate' })

    const bad = await post('/emit', { eventId: 'e2', eventKey: 'm.a.b', payload: { u: 'u1' } })
    expect(bad.status).toBe(400)
  })

  it('收件箱：只读自己的、未读筛选、标记已读', async () => {
    await pool.query(
      `insert into notify.inbox(org,id,recipient,event_id,event_key,template_key,revision,title,body)
       values ($1,'i1','u1','e1','m.a.b','t1',1,'T','B')`, [ORG])
    await pool.query(
      `insert into notify.inbox(org,id,recipient,event_id,event_key,template_key,revision,title,body)
       values ($1,'i2','other','e2','m.a.b','t1',1,'T','B')`, [ORG])

    const all = await app.request('/inbox')
    expect(((await all.json()) as { items: unknown[] }).items).toHaveLength(1)

    const unread = await app.request('/inbox?unread=1')
    expect(((await unread.json()) as { items: unknown[] }).items).toHaveLength(1)

    expect((await app.request('/inbox/i1/read', { method: 'POST' })).status).toBe(200)
    const after = await app.request('/inbox?unread=1')
    expect(((await after.json()) as { items: unknown[] }).items).toHaveLength(0)
  })

  it('事件目录：列表与单项；未知 404', async () => {
    const list = await app.request('/events')
    expect(((await list.json()) as { events: unknown[] }).events).toHaveLength(1)
    expect((await app.request('/events/m.a.b')).status).toBe(200)
    expect((await app.request('/events/nope')).status).toBe(404)
  })

  it('N1：namespace → 声明 ext 事件 → 列表/单项 → /emit 入队', async () => {
    const ns = await post('/agent/namespaces', { namespace: 'agent_a', displayName: 'A' })
    expect(ns.status).toBe(201)
    expect(await ns.json()).toMatchObject({ namespace: 'agent_a', owner: 'u1', created: true })
    expect((await post('/agent/namespaces', { namespace: 'agent_a' })).status).toBe(200)

    const decl = {
      key: 'ext.agent_a.daily',
      title: 'Daily',
      scope: { key: 'day' },
      payload: {
        user: { type: 'user', required: true },
        day: { type: 'string', required: true },
      },
      recipients: { assignee: { kind: 'field', field: 'user' } },
    }
    const created = await post('/agent/events', decl)
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ key: decl.key, version: 1, created: true })

    const list = await app.request('/events')
    const events = ((await list.json()) as { events: Array<{ key: string; source?: string }> }).events
    expect(events.find((e) => e.key === decl.key)?.source).toBe('agent')
    expect((await app.request(`/events/${encodeURIComponent(decl.key)}`)).status).toBe(200)

    const emitted = await post('/emit', {
      eventId: 'agent-e1', eventKey: decl.key,
      scope: '2026-11-14', payload: { user: 'u1', day: '2026-11-14' },
    })
    expect(emitted.status).toBe(202)
    expect(await emitted.json()).toEqual({ accepted: true })

    // 破坏性变更：新增 required 字段 ⇒ 409，要求新 key（形状本身合法，走到 diff）
    const breaking = await post('/agent/events', {
      ...decl,
      payload: { ...decl.payload, must: { type: 'string', required: true } },
    })
    expect(breaking.status).toBe(409)
    expect(await breaking.json()).toMatchObject({ error: 'AGENT_EVENT_SCHEMA_BREAKING' })
  })

  it('N1：ext emit 只允许 namespace owner（notify:manage 可代发）', async () => {
    await post('/agent/namespaces', { namespace: 'agent_a' })
    await post('/agent/events', {
      key: 'ext.agent_a.daily', title: 'D',
      payload: { user: { type: 'user', required: true } },
      recipients: { r: { kind: 'field', field: 'user' } },
    })

    const request = (userId: string, eventId: string) => {
      const emitApp = buildTestApp(
        notifyV2,
        makeIdentity({ orgId: ORG, userId, scopes: ['notify:emit'] }),
        { pool, events, addresses },
      )
      return emitApp.request('/emit', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          eventId, eventKey: 'ext.agent_a.daily', payload: { user: 'u1' },
        }),
      })
    }
    expect((await request('u1', 'own-e1')).status).toBe(202)
    expect((await request('u2', 'own-e2')).status).toBe(403)
  })

  it('N2：namespace 自动获得通用消息；template → rule → message 全链路', async () => {
    const ns = await post('/agent/namespaces', { namespace: 'agent_a', displayName: 'A' })
    expect(ns.status).toBe(201)
    expect(await ns.json()).toMatchObject({
      genericMessage: { decl: true, template: true, rule: true },
    })

    await post('/agent/events', {
      key: 'ext.agent_a.daily', title: 'D',
      payload: {
        user: { type: 'user', required: true },
        day: { type: 'string', required: true },
      },
      recipients: { assignee: { kind: 'field', field: 'user' } },
    })

    const tpl = await post('/agent/templates', {
      namespace: 'agent_a', key: 'agent_a_daily', name: 'Daily',
      eventKey: 'ext.agent_a.daily',
      contents: { in_app: { title: 'Hi {{day}}', body: 'B', link: 'https://x' } },
      publish: true,
    })
    expect(tpl.status).toBe(201)
    expect(await tpl.json()).toMatchObject({ revision: 1, published: true })

    await pool.query(
      `insert into notify.channel(org,id,provider,enabled,config,secret_refs,created_by)
       values ($1,'inapp_default','in_app',true,'{}','{}','u')
       on conflict (org,id) do nothing`, [ORG])
    const rule = await post('/agent/rules', {
      namespace: 'agent_a', eventKey: 'ext.agent_a.daily',
      recipientKey: 'assignee', templateKey: 'agent_a_daily',
      channels: ['inapp_default'],
    })
    expect(rule.status).toBe(201)
    const ruleId = (await rule.json() as { id: string }).id
    const ruleRow = await pool.query(
      'select owner_namespace from notify.rule where org=$1 and id=$2', [ORG, ruleId])
    expect(ruleRow.rows[0].owner_namespace).toBe('agent_a')

    const msg = await post('/agent/messages', {
      namespace: 'agent_a', to: 'u1', title: 'T', body: 'B',
    })
    expect(msg.status).toBe(202)
    const ev = await pool.query(
      "select event_key, producer from notify.event where org=$1 and event_key='ext.agent_a.message'", [ORG])
    expect(ev.rows[0]).toMatchObject({
      event_key: 'ext.agent_a.message', producer: 'ext:agent_a',
    })
    const tplRow = await pool.query(
      "select owner_namespace, status from notify.template where org=$1 and key='agent_generic_message__agent_a'",
      [ORG])
    expect(tplRow.rows[0]).toMatchObject({ owner_namespace: 'agent_a', status: 'published' })
  })

  it('N2：跨 namespace 写模板/规则/发消息 ⇒ 403', async () => {
    await pool.query(
      `insert into notify.agent_namespace(org,namespace,display_name,owner_user_id)
       values ($1,'agent_x','X','other')`, [ORG])
    expect((await post('/agent/templates', {
      namespace: 'agent_x', key: 'agent_x_t', name: 'T',
      eventKey: 'ext.agent_x.e', contents: { in_app: { title: 'T', body: 'B' } },
    })).status).toBe(403)
    expect((await post('/agent/rules', {
      namespace: 'agent_x', eventKey: 'ext.agent_x.e',
      recipientKey: 'r', templateKey: 't', channels: ['inapp_default'],
    })).status).toBe(403)
    expect((await post('/agent/messages', {
      namespace: 'agent_x', to: 'u1', title: 'T', body: 'B',
    })).status).toBe(403)
  })

  it('N3：外发规则默认 pending，审批后 enabled', async () => {
    await setupAgent('agent_a')
    expect((await patch('/agent/namespaces/agent_a/policy', {
      allowed_channels: ['inapp_default', 'wecom_default'],
    })).status).toBe(200)

    const pending = await post('/agent/rules', {
      namespace: 'agent_a', eventKey: 'ext.agent_a.daily',
      recipientKey: 'assignee', templateKey: 'agent_a_daily',
      channels: ['wecom_default'],
    })
    expect(pending.status).toBe(202)
    const p = await pending.json() as { id: string; approvalId: string; status: string }
    expect(p.status).toBe('pending')
    expect(p.approvalId).toBeTruthy()
    const rule = await pool.query(
      'select enabled, owner_namespace from notify.rule where org=$1 and id=$2', [ORG, p.id])
    expect(rule.rows[0]).toMatchObject({ enabled: false, owner_namespace: 'agent_a' })
    const ev = await pool.query(
      "select 1 from notify.event where org=$1 and event_key='notify.approval.pending'", [ORG])
    expect(ev.rowCount).toBe(1)

    const enable = await app.request(`/rules/${encodeURIComponent(p.id)}/enabled`, {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    expect(enable.status).toBe(403)

    const dec = await post(`/approvals/${p.approvalId}/decide`, { approve: true })
    expect(dec.status).toBe(200)
    const after = await pool.query(
      'select enabled from notify.rule where org=$1 and id=$2', [ORG, p.id])
    expect(after.rows[0].enabled).toBe(true)

    // #2324：批准即启用也进历史
    const hist = await pool.query(
      "select detail from notify.audit where org=$1 and target=$2 and action='rule.enabled' order by id desc limit 1",
      [ORG, p.id])
    expect(hist.rows[0].detail).toMatchObject({ enabled: true, approvalId: p.approvalId })
    expect(hist.rows[0].detail.snapshot).toMatchObject({
      id: p.id, enabled: true, ownerNamespace: 'agent_a',
    })
  })

  it('N3：policy 预授权外发 + 收件人/每日消息配额', async () => {
    await setupAgent('agent_q')
    expect((await patch('/agent/namespaces/agent_q/policy', {
      allowed_channels: ['inapp_default', 'wecom_default'],
      auto_publish_external: true,
      max_recipients_per_message: 2,
      max_messages_per_day: 1,
    })).status).toBe(200)

    const auto = await post('/agent/rules', {
      namespace: 'agent_q', eventKey: 'ext.agent_q.daily',
      recipientKey: 'assignee', templateKey: 'agent_q_daily',
      channels: ['wecom_default'],
    })
    expect(auto.status).toBe(201)
    const a = await auto.json() as { id: string; status: string }
    expect(a.status).toBe('enabled')
    const ap = await pool.query(
      'select status, decided_by from notify.approval where org=$1 and target_id=$2',
      [ORG, a.id])
    expect(ap.rows[0]).toMatchObject({ status: 'approved', decided_by: 'system:policy' })

    expect((await post('/agent/messages', {
      namespace: 'agent_q', to: ['u1', 'u2', 'u3'], title: 'T', body: 'B',
    })).status).toBe(429)
    expect((await post('/agent/messages', {
      namespace: 'agent_q', to: 'u1', title: 'T', body: 'B',
    })).status).toBe(202)
    expect((await post('/agent/messages', {
      namespace: 'agent_q', to: 'u1', title: 'T', body: 'B',
    })).status).toBe(429)
  })

  it('N1：跨 namespace / 非 ext key / 非法声明都被拒', async () => {
    await post('/agent/namespaces', { namespace: 'agent_b' })
    await pool.query(
      `insert into notify.agent_namespace(org,namespace,display_name,owner_user_id)
       values ($1,'agent_x','X','other')`, [ORG])

    const cross = await post('/agent/events', {
      key: 'ext.agent_x.e', title: 'E', payload: { u: { type: 'user' } },
      recipients: { r: { kind: 'field', field: 'u' } },
    })
    expect(cross.status).toBe(403)
    expect(await cross.json()).toEqual({ error: 'AGENT_NAMESPACE_FORBIDDEN' })

    expect((await post('/agent/events', {
      key: 'm.a.b', title: 'E', payload: {}, recipients: {},
    })).status).toBe(400)
    expect((await post('/agent/events', {
      key: 'ext.agent_b.e', title: 'E', payload: {},
      recipients: { r: { kind: 'field', field: 'missing' } },
    })).status).toBe(400)
  })

  it('模板：草稿 → 预览 → 发布；未知变量 400', async () => {
    const draft = await post('/templates/t1/revisions', {
      contents: { wecom_chat: { text: 'v2 {{u}}' } },
    })
    expect(draft.status).toBe(201)
    expect(await draft.json()).toEqual({ revision: 2 })

    const preview = await post('/templates/t1/preview', {
      contents: { wecom_chat: { text: '{{u}}' } },
      payload: { u: 'u1', link: 'https://x' },
    })
    expect(preview.status).toBe(200)
    expect(((await preview.json()) as { rendered: { wecom_chat: { text: string } } })
      .rendered.wecom_chat.text).toBe('u1')

    expect((await post('/templates/t1/preview', {
      contents: { wecom_chat: { text: '{{nope}}' } },
      payload: { u: 'u1', link: 'https://x' },
    })).status).toBe(400)

    const pub = await post('/templates/t1/publish', { revision: 2 })
    expect(pub.status).toBe(200)
    const t = await app.request('/templates/t1')
    expect(((await t.json()) as { publishedRevision: number }).publishedRevision).toBe(2)
  })

  it('通道：列表只回 env 键名；patch 拒密钥、允许 enabled', async () => {
    const list = await app.request('/channels')
    const body = (await list.json()) as {
      channels: { id: string; secretRefs: Record<string, string>; configured: boolean }[]
    }
    expect(body.channels[0]!.secretRefs).toEqual({ bridge_url: 'WECOM_BRIDGE_URL__X' })
    // env 键在 ⇒ 已配置；摘掉 ⇒ 立刻未配置（同一函数、同一份 env 口径，两个方向都咬住）
    expect(body.channels[0]!.configured).toBe(true)
    delete process.env.WECOM_BRIDGE_URL__X
    const un = (await (await app.request('/channels')).json()) as {
      channels: { configured: boolean }[]
    }
    expect(un.channels[0]!.configured).toBe(false)
    process.env.WECOM_BRIDGE_URL__X = 'http://bridge.test/send'

    const bad = await app.request('/channels/wecom_default', {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret_refs: { bridge_url: 'X' } }),
    })
    expect(bad.status).toBe(400)

    const ok = await app.request('/channels/wecom_default', {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
    expect(ok.status).toBe(200)

    // transport 是迁移开关：合法值放行、写错当场拒（静默落回桥 = 假绿的老路）
    const direct = await app.request('/channels/wecom_default', {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config: { transport: 'direct' } }),
    })
    expect(direct.status).toBe(200)
    const badT = await app.request('/channels/wecom_default', {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config: { transport: 'Direct' } }),
    })
    expect(badT.status).toBe(400)
  })

  it('测试发送：只给自己；第 6 次 429', async () => {
    const body = {
      templateKey: 't1', channel: 'wecom_default', payload: { u: 'u1', link: 'https://x' },
      recipient: 'other', // 必须被忽略
    }
    for (let i = 0; i < 5; i++) {
      expect((await post('/test-send', body)).status).toBe(202)
    }
    expect((await post('/test-send', body)).status).toBe(429)

    const { rows } = await pool.query(
      'select distinct recipient, is_test from notify.delivery where org=$1', [ORG])
    expect(rows).toEqual([{ recipient: 'u1', is_test: true }])
  })

  it('测试发送 webhook：不需要收件人地址，202 + pending', async () => {
    await pool.query(
      `insert into notify.channel(org,id,provider,enabled,config,secret_refs,created_by)
       values ($1,'webhook_ops','webhook',true,'{}','{}','u')`, [ORG])
    await pool.query(
      `insert into notify.template(org,key,name,event_key,status,origin,published_revision,created_by)
       values ($1,'t-webhook','T','m.a.b','published','tenant',1,'u')`, [ORG])
    await pool.query(
      `insert into notify.template_revision(org,key,revision,contents,body_hash,review_status,created_by)
       values ($1,'t-webhook',1,'{"webhook":{"text":"hi"}}','h-webhook','approved','u')`, [ORG])

    // 地址解析对 webhook 返回 null（真实宿主行为）：webhook 目标是通道 URL，不需要收件人地址。
    const webhookApp = buildTestApp(
      notifyV2,
      makeIdentity({ orgId: ORG, userId: 'u1', scopes: ['notify:manage'] }),
      { pool, events, addresses: { resolve: async () => null } },
    )
    const res = await webhookApp.request('/test-send', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        templateKey: 't-webhook', channel: 'webhook_ops',
        payload: { u: 'u1', link: 'https://x' },
      }),
    })
    expect(res.status).toBe(202)
    const row = await pool.query(
      "select status, address from notify.delivery where org=$1 and channel='webhook_ops'", [ORG])
    expect(row.rows[0]).toMatchObject({ status: 'pending', address: 'u1' })
  })

  it('publish 缺 notify:publish ⇒ 403（宿主门卫）', async () => {
    const declared = [{ method: 'POST', path: '/templates/:key/publish', scope: 'notify:publish' }]
    const guarded = new Hono<{ Variables: { identity: Identity } }>()
    guarded.use('*', async (c, next) => {
      c.set('identity', makeIdentity({ orgId: ORG, userId: 'u1', scopes: ['notify:manage'] }))
      await next()
    })
    guarded.use('/templates/:key/publish', declaredScopeGate(declared))
    guarded.route('/', notifyV2.createRouter({ pool, events, addresses }))

    const res = await guarded.request('/templates/t1/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 1 }),
    })
    expect(res.status).toBe(403)
  })

  it('POST /inbox/read-all 只标记自己的', async () => {
    await pool.query(
      `insert into notify.inbox(org,id,recipient,event_id,event_key,template_key,revision,title,body)
       values ($1,'i1','u1','e1','m.a.b','t1',1,'T','B'),
              ($1,'i2','u1','e2','m.a.b','t1',1,'T','B'),
              ($1,'i3','other','e3','m.a.b','t1',1,'T','B')`, [ORG])

    const res = await app.request('/inbox/read-all', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ marked: 2 })

    const { rows } = await pool.query(
      `select recipient, count(*) filter (where read_at is not null)::int n
         from notify.inbox where org=$1 group by recipient order by recipient`, [ORG])
    expect(rows).toEqual([
      { recipient: 'other', n: 0 },
      { recipient: 'u1', n: 2 },
    ])
  })

  it('webhook 通道健康：env 未配 ⇒ error（不假装 ok）', async () => {
    await pool.query('delete from notify.channel where org=$1', [ORG])
    await pool.query(
      `insert into notify.channel(org,id,provider,enabled,config,secret_refs,created_by)
       values ($1,'webhook_ops','webhook',true,'{}',
               '{"url":"NOTIFY_WEBHOOK_URL__NOPE__OPS","key":"NOTIFY_WEBHOOK_KEY__NOPE__OPS"}','u')`,
      [ORG])

    const res = await app.request('/channels/webhook_ops/health', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: false })

    const { rows } = await pool.query(
      "select health from notify.channel where org=$1 and id='webhook_ops'", [ORG])
    expect(String(rows[0].health)).toMatch(/^error/)

    const auditRows = await pool.query(
      "select action from notify.audit where org=$1 and target='webhook_ops' and action='channel.health'",
      [ORG])
    expect(auditRows.rowCount).toBe(1)
  })

  it('直连通道健康：凭据缺失 ⇒ credential_missing，不再报 bridge_url 未配置', async () => {
    await pool.query('delete from notify.channel where org=$1', [ORG])
    await pool.query(
      `insert into notify.channel(org,id,provider,enabled,config,secret_refs,created_by)
       values ($1,'wecom_direct','wecom_chat',true,'{"transport":"direct"}','{}','u')`, [ORG])

    const res = await app.request('/channels/wecom_direct/health', { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: false, detail: 'credential_missing' })

    const { rows } = await pool.query(
      "select health from notify.channel where org=$1 and id='wecom_direct'", [ORG])
    expect(String(rows[0].health)).toMatch(/^error:credential_missing/)
  })

  // ── D3 可送达性预检（只读）────────────────────────────────────────────────
  async function createRule(): Promise<string> {
    const res = await post('/rules', {
      eventKey: 'm.a.b', recipientKey: 'approver', templateKey: 't1',
      channels: ['wecom_default'],
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as { id: string }).id
  }

  it('resolve：sample 模式能解析出 field 收件人；带 sample 局限 warning', async () => {
    const id = await createRule()
    const res = await app.request(`/rules/${encodeURIComponent(id)}/resolve`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      mode: string; blocked: string | null
      recipients: Array<{ name: string; source: string }>; warnings: string[]
    }
    expect(body.mode).toBe('sample')
    expect(body.blocked).toBeNull()
    expect(body.recipients).toHaveLength(1)
    expect(body.warnings).toContain('sample_mode_field_recipients_unverified')
  })

  it('resolve：payload 模式缺字段 ⇒ no_recipient', async () => {
    const id = await createRule()
    const res = await app.request(`/rules/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ payload: {} }),
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { blocked: string }).blocked).toBe('no_recipient')
  })

  it('resolve：未知 id ⇒ 404；缺 payload ⇒ 400', async () => {
    expect((await app.request('/rules/nope/resolve')).status).toBe(404)
    expect((await app.request('/rules/x/resolve', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).status).toBe(400)
  })

  it('批量 deliverability：每条规则给人数（不被 :id 抢先匹配）', async () => {
    const id = await createRule()
    const res = await app.request('/rules/deliverability')
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      rules: Array<{ ruleId: string; blocked: string | null; recipientCount: number }>
    }
    const mine = body.rules.find((x) => x.ruleId === id)
    expect(mine).toMatchObject({ blocked: null, recipientCount: 1 })
  })

  it('预检只读：不产生任何 delivery', async () => {
    const id = await createRule()
    const before = (await pool.query(
      'select count(*)::int n from notify.delivery where org=$1', [ORG])).rows[0].n
    await app.request(`/rules/${encodeURIComponent(id)}/resolve`)
    await app.request('/rules/deliverability')
    const after = (await pool.query(
      'select count(*)::int n from notify.delivery where org=$1', [ORG])).rows[0].n
    expect(after).toBe(before)
  })

  it('投递重试：仅 failed/dead 可重试', async () => {
    await pool.query(
      `insert into notify.delivery
         (org,event_id,event_key,rule_id,recipient,channel,address,template_key,revision,rendered,status,attempts)
       values ($1,'e-r','m.a.b','r1','u1','wecom_default','wecom-u1','t1',1,'{}','failed',3)`, [ORG])
    const ok = await post('/deliveries/retry', {
      eventId: 'e-r', ruleId: 'r1', recipient: 'u1', channel: 'wecom_default',
    })
    expect(ok.status).toBe(200)
    const { rows } = await pool.query(
      "select status from notify.delivery where org=$1 and event_id='e-r'", [ORG])
    expect(rows[0].status).toBe('pending')

    expect((await post('/deliveries/retry', {
      eventId: 'e-r', ruleId: 'r1', recipient: 'u1', channel: 'wecom_default',
    })).status).toBe(404)
  })

  it('投递处置（ack/close，#3105）：dead 可处置且说明必填；重复 404；留审计', async () => {
    await pool.query(
      `insert into notify.delivery
         (org,event_id,event_key,rule_id,recipient,channel,address,template_key,revision,rendered,status,attempts)
       values ($1,'e-ack','m.a.b','r1','u1','wecom_default','wecom-u1','t1',1,'{}','dead',5)`, [ORG])
    const target = { eventId: 'e-ack', ruleId: 'r1', recipient: 'u1', channel: 'wecom_default' }
    // 缺复合键 ⇒ 400
    expect((await post('/deliveries/ack', { eventId: 'e-ack' })).status).toBe(400)
    // 缺处置说明 ⇒ 400（「怎么处理的」不能是空白）
    expect((await post('/deliveries/ack', { ...target, resolution: '  ' })).status).toBe(400)
    const auditsBefore = (await pool.query(
      "select count(*)::int n from notify.audit where org=$1 and action='delivery.ack'", [ORG])).rows[0].n
    expect((await post('/deliveries/ack', { ...target, resolution: '已修 decided 规则的通道（#3100）' })).status).toBe(200)
    // 已处置 ⇒ 再 ack 404
    expect((await post('/deliveries/ack', { ...target, resolution: 'x' })).status).toBe(404)

    const row = (await pool.query(
      `select acknowledged_by, resolution from notify.delivery
        where org=$1 and event_id='e-ack'`, [ORG])).rows[0]
    expect(row).toMatchObject({ resolution: '已修 decided 规则的通道（#3100）' })
    expect(row.acknowledged_by).toBeTruthy()
    const auditsAfter = (await pool.query(
      "select count(*)::int n from notify.audit where org=$1 and action='delivery.ack'", [ORG])).rows[0].n
    expect(auditsAfter).toBe(auditsBefore + 1)
  })

  // ── C（wecom）HTTP 同执法（spec 2026-11-16 §5.2 / D14）──────────────────────
  /** 手搭通道壳：宿主在 PAT/企微通道设 REQUESTER_CHANNEL，会话通道不设。 */
  const buildChannelApp = (channel: 'pat' | 'wecom', scopes: string[]) => {
    const a = new Hono<{ Variables: { identity: Identity } & RequesterVars }>()
    a.use('*', async (c, next) => {
      c.set('identity', makeIdentity({
        orgId: ORG, userId: scopes.includes('notify:publish') ? 'admin' : 'u1', scopes,
      }))
      c.set(REQUESTER_CHANNEL, channel)
      await next()
    })
    a.route('/', notifyV2.createRouter({ pool, events, addresses }))
    return a
  }

  async function setupServiceNamespace(ns = 'openclaw_acme') {
    expect(await ensureServiceNamespace(pool, ORG, ns)).toMatchObject({ ok: true })
    const cDecl: NotificationEventDecl = {
      key: `ext.${ns}.daily`, title: 'D',
      payload: { user: { type: 'user', required: true } },
      recipients: { assignee: { kind: 'field', field: 'user' } },
    }
    expect(await upsertEventDecl(pool, ORG, ns, cDecl, 'u1')).toMatchObject({ ok: true })
    await pool.query(
      `insert into notify.channel(org,id,provider,enabled,config,secret_refs,created_by)
       values ($1,'inapp_default','in_app',true,'{}','{}','u')
       on conflict (org,id) do nothing`, [ORG])
    await pool.query(
      `insert into notify.template(org,key,name,event_key,status,origin,published_revision,created_by,owner_namespace)
       values ($1,'c_daily','C',$2,'published','tenant',1,'u',$3)`, [ORG, cDecl.key, ns])
    await pool.query(
      `insert into notify.template_revision(org,key,revision,contents,body_hash,review_status,created_by)
       values ($1,'c_daily',1,'{"in_app":{"title":"Hi","body":"B"}}','hc1','approved','u')`, [ORG])
    return cDecl
  }

  it('wecom：POST /agent/rules 落 pending，namespace 钉死 service-owned（忽略 body）', async () => {
    const ns = 'openclaw_acme'
    const cDecl = await setupServiceNamespace(ns)
    process.env.NOTIFY_WECOM_NAMESPACE = ns
    try {
      const wecom = buildChannelApp('wecom', ['notify:view', 'notify:manage'])
      const res = await wecom.request('/agent/rules', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          namespace: 'someone-elses', // 必须被忽略
          eventKey: cDecl.key, recipientKey: 'assignee',
          templateKey: 'c_daily', channels: ['inapp_default'],
        }),
      })
      expect(res.status).toBe(202)
      const body = await res.json() as { id: string; status: string }
      expect(body.status).toBe('pending')
      const row = await pool.query(
        'select enabled, owner_namespace from notify.rule where org=$1 and id=$2',
        [ORG, body.id])
      expect(row.rows[0]).toEqual({ enabled: false, owner_namespace: ns })
    } finally {
      delete process.env.NOTIFY_WECOM_NAMESPACE
    }
  })

  it('wecom：POST /rules 强制 disabled；PUT enabled 无 notify:publish ⇒ 403', async () => {
    const wecom = buildChannelApp('wecom', ['notify:view', 'notify:manage'])
    const created = await wecom.request('/rules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        eventKey: 'm.a.b', recipientKey: 'approver', templateKey: 't1',
        channels: ['wecom_default'],
      }),
    })
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }
    const row = await pool.query(
      'select enabled from notify.rule where org=$1 and id=$2', [ORG, id])
    expect(row.rows[0].enabled).toBe(false)

    // C 无 notify:publish ⇒ 不能启用
    const denied = await wecom.request(`/rules/${encodeURIComponent(id)}/enabled`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ error: 'NOTIFY_PUBLISH_REQUIRED' })

    // B 路径不变：session/pat 的 app 仍可启停（既有测试已覆盖），这里钉住同一条规则。
    const enabled = await app.request(`/rules/${encodeURIComponent(id)}/enabled`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    expect(enabled.status).toBe(200)
  })

  it('wecom：restore 回放 enabled=true 也需 notify:publish（不绕过 enable 门）', async () => {
    const created = await post('/rules', {
      eventKey: 'm.a.b', recipientKey: 'approver', templateKey: 't1',
      channels: ['wecom_default'],
    })
    expect(created.status).toBe(201)
    const { id } = await created.json() as { id: string }
    // 再写一次带 snapshot 的审计（restore 的数据源）。
    expect((await post('/rules', {
      id, eventKey: 'm.a.b', recipientKey: 'approver', templateKey: 't1',
      channels: ['wecom_default'], cooldownMinutes: 3,
    })).status).toBe(201)
    const hist = await (await app.request(`/rules/${encodeURIComponent(id)}/history`)).json() as {
      history: Array<{ auditId: number; snapshot: unknown | null }>
    }
    const target = hist.history.find((h) => h.snapshot !== null)!
    const body = JSON.stringify({ auditId: target.auditId })
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    }
    const path = `/rules/${encodeURIComponent(id)}/restore`

    const denied = await buildChannelApp('wecom', ['notify:view', 'notify:manage'])
      .request(path, init)
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ error: 'NOTIFY_PUBLISH_REQUIRED' })

    // 有 notify:publish 的 wecom 人可以 restore。
    expect((await buildChannelApp(
      'wecom', ['notify:view', 'notify:manage', 'notify:publish'],
    ).request(path, init)).status).toBe(200)

    // pat/session 行为不变：默认 app 仍可 restore。
    expect((await app.request(path, init)).status).toBe(200)
  })

  it('事件声明：C（wecom+notify:manage）可写 service-owned namespace；pat 无 publish 被拒', async () => {
    const ns = 'openclaw_acme'
    expect(await ensureServiceNamespace(pool, ORG, ns)).toMatchObject({ ok: true })
    const declBody = (key: string) => ({
      key, title: 'W',
      payload: { user: { type: 'user', required: true } },
      recipients: { assignee: { kind: 'field', field: 'user' } },
    })
    const postDecl = (a: ReturnType<typeof buildChannelApp>, key: string) => a.request('/agent/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(declBody(key)),
    })

    process.env.NOTIFY_WECOM_NAMESPACE = ns
    try {
      // C：wecom + notify:manage ⇒ 可声明自己钉死 namespace 的事件。
      expect((await postDecl(
        buildChannelApp('wecom', ['notify:view', 'notify:manage']),
        `ext.${ns}.weekly`,
      )).status).toBe(201)

      // 非钉死 namespace（wecom）⇒ 拒绝（不能声明到别的 service namespace）。
      const wrongNs = await postDecl(
        buildChannelApp('wecom', ['notify:view', 'notify:manage']), 'ext.other_ns.weekly')
      expect(wrongNs.status).toBe(403)
    } finally {
      delete process.env.NOTIFY_WECOM_NAMESPACE
    }

    // pat 无 notify:publish ⇒ 拒绝。
    const denied = await postDecl(
      buildChannelApp('pat', ['notify:view', 'notify:manage']), `ext.${ns}.weekly`)
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ error: 'AGENT_NAMESPACE_FORBIDDEN' })

    // 持 notify:publish 的人可管理（同 schema 更新 ⇒ 200）。
    expect((await postDecl(
      buildChannelApp('pat', ['notify:view', 'notify:manage', 'notify:publish']),
      `ext.${ns}.weekly`,
    )).status).toBe(200)

    // human namespace 仍按 owner：publish 持有人但不是 owner ⇒ 拒；owner 可写。
    expect((await post('/agent/namespaces', { namespace: 'human_ns' })).status).toBe(201)
    expect((await postDecl(
      buildChannelApp('pat', ['notify:view', 'notify:manage', 'notify:publish']),
      'ext.human_ns.weekly',
    )).status).toBe(403)
    expect((await postDecl(
      buildChannelApp('pat', ['notify:view', 'notify:manage']),
      'ext.human_ns.weekly',
    )).status).toBe(201)
  })
})

// ── 部门收件人（组织架构 Phase C；spec 2026-10-30 §3.5；#1174）──────────────────────
describePg('routes: 部门收件人', () => {
  const ORG2 = 'org-routes2-dept'
  const declDept: NotificationEventDecl = {
    key: 'm.a.b',
    title: 't',
    payload: { u: { type: 'user', required: true }, link: { type: 'url', required: true } },
    recipients: {
      approver: { kind: 'field', field: 'u' },
      byDept: { kind: 'dept', label: '按部门' },
    },
  }
  const eventsDept = {
    get: (k: string) => (k === 'm.a.b' ? declDept : undefined),
    list: () => [declDept],
  }

  let pool: Pool
  /** 每个用例可改：选择器数据源（undefined = 宿主没注入） */
  let orgNodes: Array<{ extId: string; name: string; parentExtId: string | null; memberCount: number }> | undefined
  let app: ReturnType<typeof buildTestApp>

  const addresses = (): ChannelAddressResolver => ({
    resolve: async ({ provider, casdoorName }) =>
      provider === 'wecom_chat' ? `wecom-${casdoorName}` : casdoorName,
    ...(orgNodes === undefined ? {} : { listOrgNodes: async () => orgNodes! }),
    resolveDeptMembers: async (_org, ids) => ({
      names: ['alice'], depts: [...ids], members: 3, excluded: 1, unresolved: 1,
    }),
  })

  const rebuild = () => {
    app = buildTestApp(
      notifyV2,
      makeIdentity({ orgId: ORG2, userId: 'u1', scopes: ['notify:view', 'notify:manage'] }),
      { pool, events: eventsDept, addresses: addresses() },
    )
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applyMigrations(pool)
  })
  afterAll(async () => {
    delete process.env.WECOM_BRIDGE_URL__X
    await pool.query('delete from notify.rule where org=$1', [ORG2]).catch(() => {})
    await pool.query('delete from notify.template_revision where org=$1', [ORG2]).catch(() => {})
    await pool.query('delete from notify.template where org=$1', [ORG2]).catch(() => {})
    await pool.query('delete from notify.channel where org=$1', [ORG2]).catch(() => {})
    await pool.end()
  })
  beforeEach(async () => {
    process.env.WECOM_BRIDGE_URL__X = 'http://bridge.test/send'
    await pool.query('delete from notify.rule where org=$1', [ORG2])
    await pool.query('delete from notify.channel where org=$1', [ORG2])
    await pool.query('delete from notify.template where org=$1', [ORG2])
    await pool.query('delete from notify.template_revision where org=$1', [ORG2])
    await pool.query(
      `insert into notify.channel(org,id,provider,enabled,config,secret_refs,created_by)
       values ($1,'wecom_default','wecom_chat',true,'{}','{"bridge_url":"WECOM_BRIDGE_URL__X"}','u')`, [ORG2])
    await pool.query(
      `insert into notify.template(org,key,name,event_key,status,origin,published_revision,created_by)
       values ($1,'t1','T','m.a.b','published','tenant',1,'u')`, [ORG2])
    await pool.query(
      `insert into notify.template_revision(org,key,revision,contents,body_hash,review_status,created_by)
       values ($1,'t1',1,'{"wecom_chat":{"text":"hi"}}','h1','approved','u')`, [ORG2])
    orgNodes = [{ extId: 'D1', name: '共享中心', parentExtId: null, memberCount: 3 }]
    rebuild()
  })

  const postRule = (body: Record<string, unknown>) => app.request('/rules', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ eventKey: 'm.a.b', templateKey: 't1', channels: ['wecom_default'], ...body }),
  })

  it('★ 建部门规则：合法 id ⇒ 201，落库带 recipient_depts', async () => {
    const res = await postRule({ recipientKey: 'byDept', recipientDepts: ['D1'] })
    expect(res.status).toBe(201)
    const { id } = await res.json() as { id: string }
    const row = (await pool.query(
      'select recipient_depts from notify.rule where org=$1 and id=$2', [ORG2, id],
    )).rows[0]
    expect(row.recipient_depts).toEqual(['D1'])
  })

  it('★ 配置期 fail-closed：未知部门 400 / 组织架构未同步 409 / 解析器没注入 409', async () => {
    const unknown = await postRule({ recipientKey: 'byDept', recipientDepts: ['NOPE'] })
    expect(unknown.status).toBe(400)
    expect(await unknown.json()).toMatchObject({ error: 'RULE_DEPT_UNKNOWN', unknown: ['NOPE'] })

    orgNodes = []                       // 组织架构未同步
    rebuild()
    const unsynced = await postRule({ recipientKey: 'byDept', recipientDepts: ['D1'] })
    expect(unsynced.status).toBe(409)
    expect(await unsynced.json()).toMatchObject({ error: 'ORG_NOT_SYNCED' })

    orgNodes = undefined                // 宿主没注入选择器
    rebuild()
    const noResolver = await postRule({ recipientKey: 'byDept', recipientDepts: ['D1'] })
    expect(noResolver.status).toBe(409)
    expect(await noResolver.json()).toMatchObject({ error: 'ORG_RESOLVER_UNAVAILABLE' })

    // 一行都没落（拒在写之前）
    expect((await pool.query('select 1 from notify.rule where org=$1', [ORG2])).rowCount).toBe(0)
  })

  it('部门档没选部门 ⇒ 400 RULE_DEPTS_REQUIRED', async () => {
    const res = await postRule({ recipientKey: 'byDept' })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'RULE_DEPTS_REQUIRED' })
  })

  it('★ 预检：部门规则回展开三数 + 收件人（「将发送给 N 人」的数据源）', async () => {
    const created = await postRule({ recipientKey: 'byDept', recipientDepts: ['D1'] })
    const { id } = await created.json() as { id: string }
    const res = await app.request(`/rules/${encodeURIComponent(id)}/resolve`)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body).toMatchObject({
      blocked: null,
      recipients: [{ name: 'alice', source: 'dept' }],
      deptExpansion: { names: ['alice'], depts: ['D1'], members: 3, excluded: 1, unresolved: 1 },
    })
    // 解析器都在 ⇒ 不该出 unavailable 警告
    expect(body.warnings).not.toContain('dept_resolver_unavailable')
  })

  it('预检：宿主没注入部门解析器 ⇒ 规则阻塞 + 显式 warning', async () => {
    // 先用正常解析器建好规则，再把 app 换成「只有 resolve」的宿主面
    const created = await postRule({ recipientKey: 'byDept', recipientDepts: ['D1'] })
    const { id } = await created.json() as { id: string }
    app = buildTestApp(
      notifyV2,
      makeIdentity({ orgId: ORG2, userId: 'u1', scopes: ['notify:view', 'notify:manage'] }),
      { pool, events: eventsDept, addresses: { resolve: async () => null } },
    )
    const body = await (await app.request(`/rules/${encodeURIComponent(id)}/resolve`)).json() as Record<string, unknown>
    expect(body.blocked).toBe('dept_resolver_unavailable')
    expect(body.warnings).toContain('dept_resolver_unavailable')
    expect(body.warnings).toContain('scope_holders_unavailable')
  })

  it('GET /org-depts：注入 ⇒ 平表 + available；没注入 ⇒ available=false（前端据此禁用）', async () => {
    const ok = await (await app.request('/org-depts')).json() as { depts: unknown[]; available: boolean }
    expect(ok.available).toBe(true)
    expect(ok.depts).toEqual([{ extId: 'D1', name: '共享中心', parentExtId: null, memberCount: 3 }])

    app = buildTestApp(
      notifyV2,
      makeIdentity({ orgId: ORG2, userId: 'u1', scopes: ['notify:view', 'notify:manage'] }),
      { pool, events: eventsDept, addresses: { resolve: async () => null } },
    )
    const none = await (await app.request('/org-depts')).json() as { depts: unknown[]; available: boolean }
    expect(none.available).toBe(false)
    expect(none.depts).toEqual([])
  })
})
