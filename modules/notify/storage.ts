// storage-v2.ts — 新通知存储层（expand 阶段：rule/delivery 用 _v2 表名，Task 15 rename）。
// 纪律：org 一律由调用方传入；SQL 一律 where org=$1；本层不读请求/身份。
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import type { EnqueueEventInput, NotificationEventDecl } from '@platform/sdk'
import { diffAgentEventDecl, NAMESPACE_RE } from './domain/agent-event'
import {
  AGENT_MESSAGE_CONTENTS, agentMessageDecl, agentMessageKey,
  agentMessageRuleId, agentMessageTemplateKey,
} from './domain/agent-message'
import type { NotificationRule, RuleSnapshot } from './domain/rules'

export type RuleInput = RuleSnapshot

export type DeliveryRow = {
  org: string
  eventId: string
  eventKey: string
  ruleId: string
  recipient: string
  channel: string
  address: string
  templateKey: string
  revision: number
  rendered: Record<string, string>
  status: string
  attempts: number
  lockedUntil: string | null
  /** 非空 = 该 agent namespace 所有；null = 平台/租户人管（N5 指标归属） */
  ownerNamespace: string | null
}

export type PendingEvent = {
  org: string
  eventId: string
  eventKey: string
  scope: string
  payload: Record<string, unknown>
}

// ── 入队 ──────────────────────────────────────────────────────────────────────

export async function enqueueEvent(
  pool: Pool,
  e: EnqueueEventInput,
): Promise<{ accepted: boolean; reason?: string }> {
  const r = await pool.query(
    `insert into notify.event(org,event_id,event_key,scope,payload,producer,available_at)
     values ($1,$2,$3,$4,$5::jsonb,$6,coalesce($7::timestamptz, now()))
     on conflict (org,event_id) do nothing`,
    [e.org, e.eventId, e.eventKey, e.scope, JSON.stringify(e.payload), e.producer, e.availableAt ?? null],
  )
  return (r.rowCount ?? 0) > 0 ? { accepted: true } : { accepted: false, reason: 'duplicate' }
}

export async function claimEvents(pool: Pool, limit = 50): Promise<PendingEvent[]> {
  // N5：按 org 交错领取（同一 org 的第 1 条、第 2 条… 依次插入队列），
  // 避免单租户历史积压把其它租户的积压饿死。`for update` 必须落在基表上，
  // 不能直接锁窗口函数结果（PG 报 "FOR UPDATE is not allowed with window functions"）。
  const { rows } = await pool.query(
    `with ranked as (
       select org,event_id,
              row_number() over (partition by org order by created_at, event_id) as rn
         from notify.event
        where status='new' and available_at <= now()
          and (locked_until is null or locked_until < now())
     ), picked as (
       select e.org,e.event_id from notify.event e
         join ranked r on r.org=e.org and r.event_id=e.event_id
        order by r.rn, e.org
        limit $1
        for update of e skip locked
     )
     update notify.event e set locked_until = now() + interval '60 seconds'
       from picked p where e.org=p.org and e.event_id=p.event_id
     returning e.org, e.event_id as "eventId", e.event_key as "eventKey", e.scope, e.payload`,
    [limit],
  )
  return rows as PendingEvent[]
}

export async function markEvent(
  pool: Pool,
  ev: { org: string; eventId: string },
  status: string,
): Promise<void> {
  await pool.query(
    `update notify.event set status=$3, processed_at=now(), locked_until=null
      where org=$1 and event_id=$2`,
    [ev.org, ev.eventId, status],
  )
}

// ── 规则 ──────────────────────────────────────────────────────────────────────

export async function listRules(pool: Pool, org: string): Promise<NotificationRule[]> {
  const { rows } = await pool.query(
    `select org,id,enabled,event_key,scope,recipient_key,recipient_literal,recipient_depts,
            template_key,channels,cooldown_minutes,origin,owner_namespace,created_at
       from notify.rule where org=$1 order by created_at,id`,
    [org],
  )
  return rows.map((r) => ({
    org: r.org,
    id: r.id,
    enabled: r.enabled,
    eventKey: r.event_key,
    scope: r.scope,
    recipientKey: r.recipient_key,
    recipientLiteral: r.recipient_literal,
    recipientDepts: r.recipient_depts ?? null,
    templateKey: r.template_key,
    channels: r.channels,
    cooldownMinutes: r.cooldown_minutes,
    origin: r.origin,
    ownerNamespace: r.owner_namespace ?? null,
    createdAt: (r.created_at as Date).toISOString(),
  }))
}

export async function upsertRule(
  pool: Pool,
  org: string,
  rule: RuleInput,
  actor: string,
): Promise<void> {
  await pool.query(
    `insert into notify.rule
       (org,id,enabled,event_key,scope,recipient_key,recipient_literal,recipient_depts,
        template_key,channels,cooldown_minutes,origin,created_by,owner_namespace)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     on conflict (org,id) do update set
       enabled=excluded.enabled,
       event_key=excluded.event_key,
       scope=excluded.scope,
       recipient_key=excluded.recipient_key,
       recipient_literal=excluded.recipient_literal,
       recipient_depts=excluded.recipient_depts,
       template_key=excluded.template_key,
       channels=excluded.channels,
       cooldown_minutes=excluded.cooldown_minutes,
       origin=excluded.origin,
       owner_namespace=excluded.owner_namespace`,
    [org, rule.id, rule.enabled, rule.eventKey, rule.scope, rule.recipientKey,
     rule.recipientLiteral,
     rule.recipientDepts == null ? null : JSON.stringify([...new Set(rule.recipientDepts)]),
     rule.templateKey, rule.channels, rule.cooldownMinutes,
     rule.origin, actor, rule.ownerNamespace ?? null],
  )
}

/** 仅更新已存在的规则（restore 用）；返回 0 = 规则已不存在，绝不插入。 */
export async function updateRule(
  pool: Pool, org: string, rule: RuleInput,
): Promise<number> {
  const r = await pool.query(
    `update notify.rule set
       enabled=$3, event_key=$4, scope=$5, recipient_key=$6,
       recipient_literal=$7, recipient_depts=$8, template_key=$9,
       channels=$10, cooldown_minutes=$11, origin=$12, owner_namespace=$13
     where org=$1 and id=$2`,
    [org, rule.id, rule.enabled, rule.eventKey, rule.scope, rule.recipientKey,
     rule.recipientLiteral,
     rule.recipientDepts == null ? null : JSON.stringify([...new Set(rule.recipientDepts)]),
     rule.templateKey, rule.channels, rule.cooldownMinutes,
     rule.origin, rule.ownerNamespace ?? null],
  )
  return r.rowCount ?? 0
}

export async function setRuleEnabled(
  pool: Pool, org: string, id: string, enabled: boolean,
): Promise<number> {
  const r = await pool.query('update notify.rule set enabled=$3 where org=$1 and id=$2',
    [org, id, enabled])
  return r.rowCount ?? 0
}

export async function deleteRule(pool: Pool, org: string, id: string): Promise<number> {
  const r = await pool.query('delete from notify.rule where org=$1 and id=$2', [org, id])
  return r.rowCount ?? 0
}

// ── 模板 / 通道 ───────────────────────────────────────────────────────────────

export async function getPublishedTemplate(
  pool: Pool, org: string, key: string,
): Promise<{ revision: number; contents: Record<string, Record<string, string>> } | null> {
  const { rows } = await pool.query(
    `select r.revision, r.contents from notify.template t
       join notify.template_revision r
         on r.org=t.org and r.key=t.key and r.revision=t.published_revision
      where t.org=$1 and t.key=$2 and t.status='published'`,
    [org, key],
  )
  return rows[0]
    ? { revision: rows[0].revision as number, contents: rows[0].contents }
    : null
}

// ── 模板管理（P2）──────────────────────────────────────────────────────────────

export type TemplateSummary = {
  key: string
  name: string
  eventKey: string
  status: string
  origin: string
  /** 非空 = 该 agent namespace 所有；null/缺省 = 平台/租户人管。 */
  ownerNamespace?: string | null
  publishedRevision: number | null
  updatedAt: string
}

export type TemplateRevision = {
  revision: number
  contents: Record<string, Record<string, string>>
  bodyHash: string
  reviewStatus: string
  createdBy: string
  createdAt: string
}

export type TemplateDetail = TemplateSummary & { revisions: TemplateRevision[] }

export async function listTemplates(pool: Pool, org: string): Promise<TemplateSummary[]> {
  const { rows } = await pool.query(
    `select key,name,event_key,status,origin,published_revision,owner_namespace,updated_at
       from notify.template where org=$1 order by key`, [org])
  return rows.map((r) => ({
    key: r.key,
    name: r.name,
    eventKey: r.event_key,
    status: r.status,
    origin: r.origin,
    ownerNamespace: r.owner_namespace ?? null,
    publishedRevision: r.published_revision,
    updatedAt: (r.updated_at as Date).toISOString(),
  }))
}

export async function getTemplate(
  pool: Pool, org: string, key: string,
): Promise<TemplateDetail | null> {
  const t = await pool.query(
    `select key,name,event_key,status,origin,published_revision,owner_namespace,updated_at
       from notify.template where org=$1 and key=$2`, [org, key])
  if (!t.rows[0]) return null

  const revs = await pool.query(
    `select revision,contents,body_hash,review_status,created_by,created_at
       from notify.template_revision where org=$1 and key=$2 order by revision desc`, [org, key])
  const r = t.rows[0]
  return {
    key: r.key,
    name: r.name,
    eventKey: r.event_key,
    status: r.status,
    origin: r.origin,
    ownerNamespace: r.owner_namespace ?? null,
    publishedRevision: r.published_revision,
    updatedAt: (r.updated_at as Date).toISOString(),
    revisions: revs.rows.map((x) => ({
      revision: x.revision,
      contents: x.contents,
      bodyHash: x.body_hash,
      reviewStatus: x.review_status,
      createdBy: x.created_by,
      createdAt: (x.created_at as Date).toISOString(),
    })),
  }
}

export async function createTemplateRevision(
  pool: Pool,
  org: string,
  key: string,
  contents: Record<string, Record<string, string>>,
  actor: string,
): Promise<{ revision: number }> {
  const bodyHash = createHash('sha256').update(JSON.stringify(contents)).digest('hex').slice(0, 16)
  const { rows } = await pool.query<{ max: number }>(
    'select coalesce(max(revision),0)::int as max from notify.template_revision where org=$1 and key=$2',
    [org, key])
  const revision = Number(rows[0]!.max) + 1
  await pool.query(
    `insert into notify.template_revision(org,key,revision,contents,body_hash,review_status,created_by)
     values ($1,$2,$3,$4::jsonb,$5,'draft',$6)`,
    [org, key, revision, JSON.stringify(contents), bodyHash, actor])
  await pool.query('update notify.template set updated_at=now() where org=$1 and key=$2', [org, key])
  return { revision }
}

export async function publishTemplateRevision(
  pool: Pool,
  org: string,
  key: string,
  revision: number,
  actor: string,
): Promise<void> {
  await pool.query(
    `update notify.template_revision
        set review_status='approved', approved_by=$4, approved_at=now()
      where org=$1 and key=$2 and revision=$3`, [org, key, revision, actor])
  // 租户发布即 fork：builtin → tenant。之后 seed-builtin 不再覆盖这个 key
  //（否则下一次内置文案更新会把租户改好的版本静默顶掉）。
  await pool.query(
    `update notify.template set status='published', published_revision=$3,
       origin = case when origin='builtin' then 'tenant' else origin end,
       updated_at=now()
      where org=$1 and key=$2`, [org, key, revision])
}

export type CreateTemplateResult =
  | { ok: true; created: boolean }
  | { ok: false; reason: 'owner_mismatch' }

/** 创建 agent 模板行（草稿）；同 key 已存在时校验 owner_namespace 一致。 */
export async function createTemplate(
  pool: Pool,
  org: string,
  input: {
    key: string
    name: string
    eventKey: string
    ownerNamespace: string
    actor: string
  },
): Promise<CreateTemplateResult> {
  const ins = await pool.query(
    `insert into notify.template
       (org,key,name,event_key,status,origin,published_revision,created_by,owner_namespace)
     values ($1,$2,$3,$4,'draft','tenant',null,$5,$6)
     on conflict (org,key) do nothing
     returning key`,
    [org, input.key, input.name, input.eventKey, input.actor, input.ownerNamespace],
  )
  if (ins.rows[0]) return { ok: true, created: true }
  const existing = await pool.query(
    'select owner_namespace from notify.template where org=$1 and key=$2', [org, input.key])
  const owner = (existing.rows[0]?.owner_namespace ?? null) as string | null
  if (owner !== input.ownerNamespace) return { ok: false, reason: 'owner_mismatch' }
  return { ok: true, created: false }
}

export type EnsureAgentMessageResult = {
  decl: boolean
  template: boolean
  rule: boolean
}

/**
 * 幂等 seed 通用消息管线：`ext.<ns>.message` 声明 + 内置模板 + 默认 in-app 规则。
 * 已存在的一律不动（租户/agent 改过的文案与规则不被覆盖）。
 */
export async function ensureAgentMessageDefaults(
  pool: Pool,
  org: string,
  namespace: string,
  actor = 'system',
): Promise<EnsureAgentMessageResult> {
  const decl = agentMessageDecl(namespace)
  const templateKey = agentMessageTemplateKey(namespace)
  const ruleId = agentMessageRuleId(namespace)
  const hash = createHash('sha256')
    .update(JSON.stringify(AGENT_MESSAGE_CONTENTS))
    .digest('hex')
    .slice(0, 16)
  const client = await pool.connect()
  try {
    await client.query('begin')
    const declIns = await client.query(
      `insert into notify.event_decl
         (org,namespace,key,version,title,description,scope_key,payload_schema,recipients,defaults,created_by)
       values ($1,$2,$3,1,$4,$5,null,$6::jsonb,$7::jsonb,$8::jsonb,$9)
       on conflict (org,key) do nothing`,
      [org, namespace, decl.key, decl.title, decl.description ?? null,
       JSON.stringify(decl.payload), JSON.stringify(decl.recipients),
       JSON.stringify(decl.defaults), actor],
    )

    const tplIns = await client.query(
      `insert into notify.template
         (org,key,name,event_key,status,origin,published_revision,created_by,owner_namespace)
       values ($1,$2,'通用消息',$3,'published','tenant',1,$4,$5)
       on conflict (org,key) do nothing`,
      [org, templateKey, decl.key, actor, namespace],
    )
    const tplRow = await client.query<{ published_revision: number | null }>(
      'select published_revision from notify.template where org=$1 and key=$2',
      [org, templateKey],
    )
    const existingRev = await client.query(
      'select 1 from notify.template_revision where org=$1 and key=$2 and body_hash=$3',
      [org, templateKey, hash],
    )
    // 只在新模板、或模板还没有发布指针时补 revision；已有发布版本（agent 改过）一律不动。
    const needsPublish = (tplIns.rowCount ?? 0) > 0
      || tplRow.rows[0]?.published_revision == null
    if (needsPublish && existingRev.rows.length === 0) {
      const max = await client.query<{ max: number }>(
        'select coalesce(max(revision),0)::int as max from notify.template_revision where org=$1 and key=$2',
        [org, templateKey],
      )
      const next = Number(max.rows[0]!.max) + 1
      await client.query(
        `insert into notify.template_revision
           (org,key,revision,contents,body_hash,review_status,created_by,approved_by,approved_at)
         values ($1,$2,$3,$4::jsonb,$5,'approved','system','system',now())`,
        [org, templateKey, next, JSON.stringify(AGENT_MESSAGE_CONTENTS), hash],
      )
      await client.query(
        `update notify.template
            set status='published', published_revision=$3, updated_at=now()
          where org=$1 and key=$2`,
        [org, templateKey, next],
      )
    }

    const ruleIns = await client.query(
      `insert into notify.rule
         (org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by,owner_namespace)
       values ($1,$2,true,$3,'*','to',$4,'{inapp_default}'::text[],'derived','system',$5)
       on conflict (org,id) do nothing`,
      [org, ruleId, decl.key, templateKey, namespace],
    )
    await client.query('commit')
    return {
      decl: (declIns.rowCount ?? 0) > 0,
      template: (tplIns.rowCount ?? 0) > 0,
      rule: (ruleIns.rowCount ?? 0) > 0,
    }
  } catch (e) {
    await client.query('rollback').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

export async function audit(
  pool: Pool,
  org: string,
  actor: string,
  action: string,
  target: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await pool.query(
    `insert into notify.audit(org,actor,action,target,detail) values ($1,$2,$3,$4,$5::jsonb)`,
    [org, actor, action, target, JSON.stringify(detail)])
}

export type ChannelRow = {
  org: string
  id: string
  provider: string
  enabled: boolean
  config: Record<string, unknown>
  secret_refs: Record<string, string>
}

export async function getChannel(pool: Pool, org: string, id: string): Promise<ChannelRow | null> {
  const { rows } = await pool.query(
    `select org,id,provider,enabled,config,secret_refs from notify.channel
      where org=$1 and id=$2`,
    [org, id],
  )
  return (rows[0] as ChannelRow | undefined) ?? null
}

// ── 通道管理（P2）──────────────────────────────────────────────────────────────

export type ChannelView = {
  id: string
  provider: string
  enabled: boolean
  config: Record<string, unknown>
  secretRefs: Record<string, string>
  health: string | null
  healthAt: string | null
}

export async function listChannels(pool: Pool, org: string): Promise<ChannelView[]> {
  const { rows } = await pool.query(
    `select id,provider,enabled,config,secret_refs,health,health_at
       from notify.channel where org=$1 order by id`, [org])
  return rows.map((r) => ({
    id: r.id,
    provider: r.provider,
    enabled: r.enabled,
    config: r.config,
    secretRefs: r.secret_refs,
    health: r.health,
    healthAt: r.health_at ? (r.health_at as Date).toISOString() : null,
  }))
}

/** 该通道的每个 secret_refs env 键在当前进程 env 都有值 ⇒ configured */
export function channelConfigured(
  secretRefs: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return Object.values(secretRefs).every((k) => !!env[k])
}

export async function patchChannel(
  pool: Pool,
  org: string,
  id: string,
  patch: { enabled?: boolean; config?: Record<string, unknown> },
  actor: string,
): Promise<number> {
  const r = await pool.query(
    `update notify.channel set
       enabled = coalesce($3, enabled),
       config = case when $4::jsonb is null then config else config || $4::jsonb end,
       updated_at = now()
     where org=$1 and id=$2`,
    [org, id, patch.enabled ?? null, patch.config ? JSON.stringify(patch.config) : null])
  if ((r.rowCount ?? 0) > 0) await audit(pool, org, actor, 'channel.patch', id, patch)
  return r.rowCount ?? 0
}

export async function setChannelHealth(
  pool: Pool, org: string, id: string, health: string, detail?: string,
): Promise<void> {
  await pool.query(
    'update notify.channel set health=$3, health_at=now(), updated_at=now() where org=$1 and id=$2',
    [org, id, detail ? `${health}:${detail}` : health])
}

/** 规则校验用：本 org 已启用的通道 id 集合 */
export async function listEnabledChannelIds(pool: Pool, org: string): Promise<Set<string>> {
  const { rows } = await pool.query(
    'select id from notify.channel where org=$1 and enabled', [org])
  return new Set(rows.map((r) => r.id as string))
}

/** 规则校验用：本 org 已发布的模板 key 集合 */
export async function listPublishedTemplateKeys(pool: Pool, org: string): Promise<Set<string>> {
  const { rows } = await pool.query(
    "select key from notify.template where org=$1 and status='published'", [org])
  return new Set(rows.map((r) => r.key as string))
}

// ── 投递 ──────────────────────────────────────────────────────────────────────

export type InsertDeliveryInput = {
  org: string
  eventId: string
  eventKey: string
  ruleId: string
  recipient: string
  channel: string
  address: string
  templateKey: string
  revision: number
  rendered: unknown
  /**
   * `skipped` = 该通道不适用（无地址 / 模板无该通道内容 / 渲染失败）——终态但**不是失败**，
   * 不参与健康判红、不重试；「谁收不到、为什么」由 `delivery-stats` 的 skipped 清单回答。
   */
  status: 'pending' | 'suppressed' | 'dead' | 'skipped'
  isTest?: boolean
  lastError?: string
  /** 非空 = 该 agent namespace 所有；null/缺省 = 平台/租户人管 */
  ownerNamespace?: string | null
}

export async function insertDelivery(pool: Pool, d: InsertDeliveryInput): Promise<void> {
  await pool.query(
    `insert into notify.delivery
       (org,event_id,event_key,rule_id,recipient,channel,address,template_key,revision,rendered,status,is_test,last_error,owner_namespace)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14)
     on conflict (org,event_id,rule_id,recipient,channel) do nothing`,
    [d.org, d.eventId, d.eventKey, d.ruleId, d.recipient, d.channel, d.address, d.templateKey,
     d.revision, JSON.stringify(d.rendered), d.status, d.isTest ?? false, d.lastError ?? null,
     d.ownerNamespace ?? null],
  )
}

export async function claimDueDeliveries(pool: Pool, limit = 50): Promise<DeliveryRow[]> {
  // N5：与 claimEvents 同口径——按 org 交错，避免单租户积压占满一批。
  const { rows } = await pool.query(
    `with ranked as (
       select org,event_id,rule_id,recipient,channel,
              row_number() over (partition by org order by next_attempt_at) as rn
         from notify.delivery
        where status in ('pending','failed') and next_attempt_at <= now()
          and (locked_until is null or locked_until < now())
     ), picked as (
       select d.org,d.event_id,d.rule_id,d.recipient,d.channel from notify.delivery d
         join ranked r on r.org=d.org and r.event_id=d.event_id and r.rule_id=d.rule_id
                      and r.recipient=d.recipient and r.channel=d.channel
        order by r.rn, d.org
        limit $1
        for update of d skip locked
     )
     update notify.delivery d set locked_until = now() + interval '60 seconds', updated_at = now()
       from picked p
      where d.org=p.org and d.event_id=p.event_id and d.rule_id=p.rule_id
        and d.recipient=p.recipient and d.channel=p.channel
     returning d.org, d.event_id, d.event_key, d.rule_id, d.recipient, d.channel, d.address,
               d.template_key, d.revision, d.rendered, d.status, d.attempts, d.locked_until,
               d.owner_namespace`,
    [limit],
  )
  return rows.map((r) => ({
    org: r.org,
    eventId: r.event_id,
    eventKey: r.event_key,
    ruleId: r.rule_id,
    recipient: r.recipient,
    channel: r.channel,
    address: r.address,
    templateKey: r.template_key,
    revision: r.revision,
    rendered: r.rendered,
    status: r.status,
    attempts: r.attempts,
    lockedUntil: r.locked_until ? (r.locked_until as Date).toISOString() : null,
    ownerNamespace: (r.owner_namespace as string | null) ?? null,
  }))
}

export function deliveryKey(d: {
  eventId: string; ruleId: string; recipient: string; channel: string
}): string {
  return `${d.eventId}|${d.ruleId}|${d.recipient}|${d.channel}`
}

export async function insertAttempt(
  pool: Pool,
  d: DeliveryRow,
  r: { ok: true } | { ok: false; kind: string; code: string; summary: string },
): Promise<void> {
  await pool.query(
    `insert into notify.delivery_attempt
       (org,delivery_key,attempt_no,provider,status,error_code,error_summary)
     values ($1,$2,$3,$4,$5,$6,$7)`,
    [d.org, deliveryKey(d), d.attempts + 1, d.channel, r.ok ? 'sent' : 'failed',
     r.ok ? null : r.code, r.ok ? null : r.summary],
  )
}

/** 只按投递键更新时用的最小形状（不需要整行） */
export type DeliveryKey = Pick<DeliveryRow, 'org' | 'eventId' | 'ruleId' | 'recipient' | 'channel'>

export async function markDeliverySent(pool: Pool, d: DeliveryKey): Promise<void> {
  await pool.query(
    `update notify.delivery set status='sent', attempts=attempts+1, locked_until=null,
       sent_at=now(), updated_at=now()
      where org=$1 and event_id=$2 and rule_id=$3 and recipient=$4 and channel=$5`,
    [d.org, d.eventId, d.ruleId, d.recipient, d.channel],
  )
}

/**
 * 限流/主动顺延：**不消耗 attempts**。
 *
 * 与 `markDeliveryFailed` 的区别：provider 失败要计入重试预算；限流只是“现在别发”，
 * 若也 attempts+1，连续 5 个限流窗口就会把一条本来能发的消息判死。
 */
export async function deferDelivery(
  pool: Pool, d: DeliveryKey, msg: string, at: Date,
): Promise<void> {
  await pool.query(
    `update notify.delivery set status='failed', locked_until=null,
       next_attempt_at=$6, last_error=$7, updated_at=now()
      where org=$1 and event_id=$2 and rule_id=$3 and recipient=$4 and channel=$5`,
    [d.org, d.eventId, d.ruleId, d.recipient, d.channel, at.toISOString(), msg],
  )
}

export async function markDeliveryFailed(
  pool: Pool, d: DeliveryKey, msg: string, at: Date,
): Promise<void> {
  await pool.query(
    `update notify.delivery set status='failed', attempts=attempts+1, locked_until=null,
       next_attempt_at=$6, last_error=$7, updated_at=now()
      where org=$1 and event_id=$2 and rule_id=$3 and recipient=$4 and channel=$5`,
    [d.org, d.eventId, d.ruleId, d.recipient, d.channel, at.toISOString(), msg],
  )
}

export async function markDeliveryDead(pool: Pool, d: DeliveryKey, msg: string): Promise<void> {
  await pool.query(
    `update notify.delivery set status='dead', attempts=attempts+1, locked_until=null,
       last_error=$6, updated_at=now()
      where org=$1 and event_id=$2 and rule_id=$3 and recipient=$4 and channel=$5`,
    [d.org, d.eventId, d.ruleId, d.recipient, d.channel, msg],
  )
}

export async function isCoolingDown(
  pool: Pool,
  org: string,
  rule: { id: string; cooldownMinutes: number | null },
  recipient: string,
  now: Date,
): Promise<boolean> {
  if (!rule.cooldownMinutes || rule.cooldownMinutes <= 0) return false
  const { rows } = await pool.query(
    `select 1 from notify.delivery
      where org=$1 and rule_id=$2 and recipient=$3 and status='sent'
        and sent_at is not null
        and sent_at > $4::timestamptz - ($5 || ' minutes')::interval
      limit 1`,
    [org, rule.id, recipient, now.toISOString(), String(rule.cooldownMinutes)],
  )
  return rows.length > 0
}

// ── 回执列表（console） ───────────────────────────────────────────────────────

export async function listDeliveries(
  pool: Pool,
  org: string,
  limit = 100,
  opts: { namespace?: string } = {},
) {
  const { rows } = await pool.query(
    `select event_id,event_key,rule_id,recipient,channel,address,template_key,revision,
            status,attempts,is_test,last_error,created_at,owner_namespace,
            acknowledged_at,acknowledged_by,resolution
       from notify.delivery
      where org=$1 and ($3::text is null or owner_namespace=$3)
      order by created_at desc limit $2`,
    [org, limit, opts.namespace ?? null],
  )
  return rows.map((r) => ({
    eventId: r.event_id,
    eventKey: r.event_key,
    ruleId: r.rule_id,
    recipient: r.recipient,
    channel: r.channel,
    address: r.address,
    templateKey: r.template_key,
    revision: r.revision,
    status: r.status,
    attempts: r.attempts,
    isTest: r.is_test,
    lastError: r.last_error,
    createdAt: (r.created_at as Date).toISOString(),
    ownerNamespace: (r.owner_namespace as string | null) ?? null,
    // dead 的处置（#3105）：null = 未处置
    acknowledgedAt: r.acknowledged_at ? (r.acknowledged_at as Date).toISOString() : null,
    acknowledgedBy: (r.acknowledged_by as string | null) ?? null,
    resolution: (r.resolution as string | null) ?? null,
  }))
}

export type NamespaceStat = {
  /** null = 平台/租户人管（非 agent namespace） */
  namespace: string | null
  events: number
  deliveries: number
  sent: number
  failed: number
  dead: number
  /** 通道级跳过（无地址/无内容）：终态但不是失败，不计健康红。 */
  skipped: number
  /** pending 超过 10 分钟（与 health 的 stale 同口径） */
  stalePending: number
}

/**
 * per-namespace 运营指标（N5）。
 *
 * 事件侧 namespace 从 `ext.<ns>.<event>` 推导（平台事件归 null 桶）；投递侧读
 * `delivery.owner_namespace`（入队时从规则冻结）。两侧都按 `created_at` 窗口过滤。
 */
export async function namespaceStats(
  pool: Pool,
  org: string,
  opts: { namespace?: string; sinceHours?: number } = {},
): Promise<NamespaceStat[]> {
  const sinceHours = Math.min(Math.max(Math.trunc(opts.sinceHours ?? 24), 1), 24 * 30)
  const { rows } = await pool.query(
    `with ev as (
       select coalesce(case when event_key like 'ext.%' then split_part(event_key,'.',2) end,'') as namespace,
              count(*)::int as events
         from notify.event
        where org=$1 and created_at >= now() - ($3 || ' hours')::interval
          and ($2::text is null
               or (case when event_key like 'ext.%' then split_part(event_key,'.',2) end)=$2)
        group by 1
     ), dv as (
       select coalesce(owner_namespace,'') as namespace,
              count(*)::int as deliveries,
              count(*) filter (where status='sent')::int as sent,
              count(*) filter (where status='failed')::int as failed,
              count(*) filter (where status='dead')::int as dead,
              count(*) filter (where status='skipped')::int as skipped,
              count(*) filter (where status='pending' and created_at < now()-interval '10 minutes')::int
                as stale_pending
         from notify.delivery
        where org=$1 and created_at >= now() - ($3 || ' hours')::interval
          and ($2::text is null or owner_namespace=$2)
        group by 1
     ),
     ns_keys as (
       select namespace from ev
       union
       select namespace from dv
     )
     select nullif(namespace,'') as namespace,
            coalesce(ev.events,0)::int as events,
            coalesce(dv.deliveries,0)::int as deliveries,
            coalesce(dv.sent,0)::int as sent,
            coalesce(dv.failed,0)::int as failed,
            coalesce(dv.dead,0)::int as dead,
            coalesce(dv.skipped,0)::int as skipped,
            coalesce(dv.stale_pending,0)::int as "stalePending"
       from ns_keys
       left join ev using (namespace)
       left join dv using (namespace)
      order by 1 nulls last`,
    [org, opts.namespace ?? null, String(sinceHours)],
  )
  return rows as NamespaceStat[]
}

/** 每通道限流：窗口内已 sent 的条数 */
export async function countChannelSends(
  pool: Pool, org: string, channel: string, windowSeconds = 60,
): Promise<number> {
  const { rows } = await pool.query(
    `select count(*)::int n from notify.delivery
      where org=$1 and channel=$2 and status='sent'
        and sent_at is not null
        and sent_at > now() - ($3 || ' seconds')::interval`,
    [org, channel, String(windowSeconds)])
  return rows[0].n as number
}

/**
 * 手动重试：只把 failed/dead 置回 pending；返回 0 = 不存在或不可重试。
 *
 * 重试同时**清掉处置痕迹**（#3105）：重试 = 撤销之前的 ack 并重新入队——再死一次就是一条
 * 新的未处置 dead，不能顶着「已处理」的外衣躲过健康面。
 */
export async function retryDelivery(
  pool: Pool,
  org: string,
  k: { eventId: string; ruleId: string; recipient: string; channel: string },
): Promise<number> {
  const r = await pool.query(
    `update notify.delivery
        set status='pending', next_attempt_at=now(), locked_until=null, last_error=null,
            acknowledged_at=null, acknowledged_by=null, resolution=null, updated_at=now()
      where org=$1 and event_id=$2 and rule_id=$3 and recipient=$4 and channel=$5
        and status in ('failed','dead')`,
    [org, k.eventId, k.ruleId, k.recipient, k.channel])
  return r.rowCount ?? 0
}

/**
 * dead 的处置（ack/close，#3105）：记「谁、何时、怎么处理的」。返回 0 = 不是 dead / 已处置 / 说明为空。
 *
 * dead 是终态但不是结案：健康面只看**未处置**的 dead，所以处置是让红灯「有依据地」熄灭的唯一出口
 * （另一个出口是重试）。`resolution` 必填——「怎么处理的」是这条记录存在的全部意义；
 * 空白说明等于把 ack 降级成「我知道了」的静音按钮。
 */
export async function acknowledgeDelivery(
  pool: Pool,
  org: string,
  k: { eventId: string; ruleId: string; recipient: string; channel: string },
  by: string,
  resolution: string,
): Promise<number> {
  const note = resolution.trim()
  if (note === '') return 0
  const r = await pool.query(
    `update notify.delivery
        set acknowledged_at=now(), acknowledged_by=$6, resolution=$7, updated_at=now()
      where org=$1 and event_id=$2 and rule_id=$3 and recipient=$4 and channel=$5
        and status='dead' and acknowledged_at is null`,
    [org, k.eventId, k.ruleId, k.recipient, k.channel, by, note])
  return r.rowCount ?? 0
}

/** 测试发送速率：同一收件人最近 1 分钟的测试投递数 */
export async function countRecentTestDeliveries(
  pool: Pool, org: string, recipient: string,
): Promise<number> {
  const { rows } = await pool.query(
    `select count(*)::int n from notify.delivery
      where org=$1 and recipient=$2 and is_test and created_at > now()-interval '1 minute'`,
    [org, recipient])
  return rows[0].n as number
}

// ── in-app 收件箱 ─────────────────────────────────────────────────────────────

export async function listInbox(
  pool: Pool, org: string, recipient: string, unreadOnly: boolean,
) {
  const { rows } = await pool.query(
    `select id,event_id,event_key,title,body,link,read_at,created_at
       from notify.inbox
      where org=$1 and recipient=$2 ${unreadOnly ? 'and read_at is null' : ''}
      order by created_at desc limit 100`,
    [org, recipient],
  )
  return rows.map((r) => ({
    id: r.id,
    eventId: r.event_id,
    eventKey: r.event_key,
    title: r.title,
    body: r.body,
    link: r.link,
    readAt: r.read_at ? (r.read_at as Date).toISOString() : null,
    createdAt: (r.created_at as Date).toISOString(),
  }))
}

export async function markAllInboxRead(
  pool: Pool, org: string, recipient: string,
): Promise<number> {
  const r = await pool.query(
    'update notify.inbox set read_at=now() where org=$1 and recipient=$2 and read_at is null',
    [org, recipient])
  return r.rowCount ?? 0
}

/** 保留期清理：只删终态/过期行；返回各表删除条数。 */
export async function purgeOldNotifications(
  pool: Pool,
  opts: {
    inboxDays: number
    attemptDays: number
    deliveryDays: number
    eventDays: number
    auditDays: number
  },
): Promise<{
  inbox: number
  attempts: number
  deliveries: number
  events: number
  audit: number
}> {
  const inbox = await pool.query(
    `-- org-exempt: 保留策略（运维 job）：按创建时间清全租户过期通知，跨租户是有意语义
     delete from notify.inbox where created_at < now() - ($1 || ' days')::interval`,
    [String(opts.inboxDays)])
  const attempts = await pool.query(
    `-- org-exempt: 保留策略（运维 job）：按创建时间清全租户过期投递尝试
     delete from notify.delivery_attempt where created_at < now() - ($1 || ' days')::interval`,
    [String(opts.attemptDays)])
  const deliveries = await pool.query(
    `-- org-exempt: 保留策略（运维 job）：按创建时间清全租户已终态投递
     -- 未处置的 dead **不删**（#3105）：它是「还没人认领的故障」，保留期不能替人把它抹掉
     --（那正是 7 天窗口的老问题换了个地方复发）。ack 之后随终态一起清。
     delete from notify.delivery
      where created_at < now() - ($1 || ' days')::interval
        and (status in ('sent','suppressed','skipped')
             or (status='dead' and acknowledged_at is not null))`,
    [String(opts.deliveryDays)])
  // 只删终态事件：`new` 是未处理（含延迟未到期）的事件，保留期不能替 worker 做丢弃决定。
  const events = await pool.query(
    `-- org-exempt: 保留策略（运维 job）：按创建时间清全租户已终态事件
     delete from notify.event
      where created_at < now() - ($1 || ' days')::interval
        and status <> 'new'`,
    [String(opts.eventDays)])
  const auditRows = await pool.query(
    `-- org-exempt: 保留策略（运维 job）：按创建时间清全租户过期审计（保留期即策略本身）
     delete from notify.audit where created_at < now() - ($1 || ' days')::interval`,
    [String(opts.auditDays)])
  return {
    inbox: inbox.rowCount ?? 0,
    attempts: attempts.rowCount ?? 0,
    deliveries: deliveries.rowCount ?? 0,
    events: events.rowCount ?? 0,
    audit: auditRows.rowCount ?? 0,
  }
}

export async function markInboxRead(
  pool: Pool, org: string, recipient: string, id: string,
): Promise<void> {
  await pool.query(
    'update notify.inbox set read_at=now() where org=$1 and recipient=$2 and id=$3',
    [org, recipient, id],
  )
}

// ── 租户/agent 命名空间与事件声明（N1 双平面）────────────────────────────────

export type AgentNamespaceRow = {
  org: string
  namespace: string
  displayName: string
  ownerUserId: string
  status: string
  policy: Record<string, unknown>
  /** true = 部署（system:openclaw）持有；只接受 C 通道（allowServiceNamespace）写入。 */
  serviceOwned: boolean
  createdAt: string
  updatedAt: string
}

function toNamespaceRow(r: Record<string, unknown>): AgentNamespaceRow {
  return {
    org: r.org as string,
    namespace: r.namespace as string,
    displayName: r.display_name as string,
    ownerUserId: r.owner_user_id as string,
    status: r.status as string,
    policy: (r.policy as Record<string, unknown>) ?? {},
    serviceOwned: r.service_owned === true,
    createdAt: (r.created_at as Date).toISOString(),
    updatedAt: (r.updated_at as Date).toISOString(),
  }
}

const NAMESPACE_COLUMNS =
  'org,namespace,display_name,owner_user_id,status,policy,service_owned,created_at,updated_at'

export async function getAgentNamespace(
  pool: Pool, org: string, namespace: string,
): Promise<AgentNamespaceRow | null> {
  const { rows } = await pool.query(
    `select ${NAMESPACE_COLUMNS}
       from notify.agent_namespace where org=$1 and namespace=$2`, [org, namespace])
  return rows[0] ? toNamespaceRow(rows[0]) : null
}

export async function listAgentNamespaces(
  pool: Pool, org: string,
): Promise<AgentNamespaceRow[]> {
  const { rows } = await pool.query(
    `select ${NAMESPACE_COLUMNS}
       from notify.agent_namespace where org=$1 order by namespace`, [org])
  return rows.map(toNamespaceRow)
}

export async function createAgentNamespace(
  pool: Pool,
  org: string,
  input: { namespace: string; displayName: string; ownerUserId: string; policy?: Record<string, unknown> },
): Promise<{ created: boolean; row: AgentNamespaceRow }> {
  const ins = await pool.query(
    `insert into notify.agent_namespace(org,namespace,display_name,owner_user_id,policy)
     values ($1,$2,$3,$4,$5::jsonb)
     on conflict (org,namespace) do nothing
     returning ${NAMESPACE_COLUMNS}`,
    [org, input.namespace, input.displayName, input.ownerUserId, JSON.stringify(input.policy ?? {})],
  )
  if (ins.rows[0]) return { created: true, row: toNamespaceRow(ins.rows[0]) }
  const existing = await getAgentNamespace(pool, org, input.namespace)
  if (!existing) throw new Error('agent namespace disappeared during insert')
  return { created: false, row: existing }
}

export type EnsureServiceNamespaceResult =
  | { ok: true; row: AgentNamespaceRow }
  | { ok: false; code: 'namespace_invalid' | 'namespace_conflict' }

/**
 * 幂等确保一个 **service-owned** agent namespace（C 的钉死 namespace，spec D14）。
 *
 * - namespace 必须满足 `NAMESPACE_RE`（与表约束同源，先拒再打库）；
 * - 已存在且 `service_owned=false` ⇒ `namespace_conflict`（**绝不**把人的 namespace
 *   静默改成 service-owned）；
 * - owner 记为 `system:openclaw`，规则/审计的 `created_by` 仍是人类 `userId`。
 */
export async function ensureServiceNamespace(
  pool: Pool, org: string, namespace: string,
): Promise<EnsureServiceNamespaceResult> {
  if (!NAMESPACE_RE.test(namespace)) return { ok: false, code: 'namespace_invalid' }
  await pool.query(
    `insert into notify.agent_namespace
       (org,namespace,display_name,owner_user_id,status,service_owned)
     values ($1,$2,'openclaw','system:openclaw','active',true)
     on conflict (org,namespace) do nothing`,
    [org, namespace],
  )
  const row = await getAgentNamespace(pool, org, namespace)
  if (!row) throw new Error('service namespace disappeared during insert')
  if (!row.serviceOwned) return { ok: false, code: 'namespace_conflict' }
  return { ok: true, row }
}

export async function setAgentNamespacePolicy(
  pool: Pool,
  org: string,
  namespace: string,
  policy: Record<string, unknown>,
): Promise<number> {
  const r = await pool.query(
    `update notify.agent_namespace set policy=$3::jsonb, updated_at=now()
      where org=$1 and namespace=$2`,
    [org, namespace, JSON.stringify(policy)],
  )
  return r.rowCount ?? 0
}

export type ApprovalRow = {
  id: string
  org: string
  namespace: string
  kind: 'template' | 'rule' | 'schedule'
  targetId: string
  status: 'pending' | 'approved' | 'rejected'
  requestedBy: string
  decidedBy: string | null
  reason: string | null
  detail: Record<string, unknown>
  createdAt: string
  decidedAt: string | null
}

function toApprovalRow(r: Record<string, unknown>): ApprovalRow {
  return {
    id: String(r.id),
    org: r.org as string,
    namespace: r.namespace as string,
    kind: r.kind as ApprovalRow['kind'],
    targetId: r.target_id as string,
    status: r.status as ApprovalRow['status'],
    requestedBy: r.requested_by as string,
    decidedBy: (r.decided_by as string | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    detail: (r.detail as Record<string, unknown>) ?? {},
    createdAt: (r.created_at as Date).toISOString(),
    decidedAt: r.decided_at ? (r.decided_at as Date).toISOString() : null,
  }
}

export async function createApproval(
  pool: Pool,
  org: string,
  input: {
    namespace: string
    kind: ApprovalRow['kind']
    targetId: string
    requestedBy: string
    status?: 'pending' | 'approved'
    decidedBy?: string | null
    reason?: string | null
    detail?: Record<string, unknown>
  },
): Promise<ApprovalRow> {
  const { rows } = await pool.query(
    `insert into notify.approval
       (org,namespace,kind,target_id,status,requested_by,decided_by,reason,detail,decided_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,
             case when $5='approved' then now() else null end)
     returning *`,
    [org, input.namespace, input.kind, input.targetId, input.status ?? 'pending',
     input.requestedBy, input.decidedBy ?? null, input.reason ?? null,
     JSON.stringify(input.detail ?? {})],
  )
  return toApprovalRow(rows[0])
}

export async function getApproval(
  pool: Pool, org: string, id: string,
): Promise<ApprovalRow | null> {
  const { rows } = await pool.query(
    'select * from notify.approval where org=$1 and id=$2', [org, id])
  return rows[0] ? toApprovalRow(rows[0]) : null
}

export async function listApprovals(
  pool: Pool, org: string, status?: string,
): Promise<ApprovalRow[]> {
  const { rows } = await pool.query(
    `select * from notify.approval
      where org=$1 and ($2::text is null or status=$2)
      order by created_at desc`,
    [org, status ?? null])
  return rows.map(toApprovalRow)
}

export async function decideApproval(
  pool: Pool,
  org: string,
  id: string,
  approve: boolean,
  decidedBy: string,
  reason?: string | null,
): Promise<ApprovalRow | null> {
  const { rows } = await pool.query(
    `update notify.approval set
       status=$3, decided_by=$4, reason=$5, decided_at=now()
     where org=$1 and id=$2 and status='pending'
     returning *`,
    [org, id, approve ? 'approved' : 'rejected', decidedBy, reason ?? null],
  )
  return rows[0] ? toApprovalRow(rows[0]) : null
}

/** 规则是否已有 approved 审批（外发规则启用闸门）。 */
export async function hasApprovedRuleApproval(
  pool: Pool, org: string, ruleId: string,
): Promise<boolean> {
  const { rows } = await pool.query(
    `select 1 from notify.approval
      where org=$1 and kind='rule' and target_id=$2 and status='approved' limit 1`,
    [org, ruleId])
  return rows.length > 0
}

export async function countActiveAgentRules(
  pool: Pool, org: string, namespace: string,
): Promise<number> {
  const { rows } = await pool.query(
    `select count(*)::int n from notify.rule
      where org=$1 and owner_namespace=$2 and enabled`, [org, namespace])
  return rows[0].n as number
}

export async function countAgentMessagesToday(
  pool: Pool, org: string, namespace: string,
): Promise<number> {
  const { rows } = await pool.query(
    `select count(*)::int n from notify.event
      where org=$1 and producer=$2 and event_key=$3
        and created_at > now()-interval '24 hours'`,
    [org, `ext:${namespace}`, agentMessageKey(namespace)])
  return rows[0].n as number
}

export type EventDeclRow = {
  org: string
  namespace: string
  key: string
  version: number
  title: string
  description: string | null
  scopeKey: string | null
  payload: Record<string, unknown>
  recipients: Record<string, unknown>
  defaults: Record<string, unknown> | null
  status: string
  createdBy: string
  createdAt: string
  updatedAt: string
}

function toDecl(row: EventDeclRow): NotificationEventDecl {
  return {
    key: row.key,
    title: row.title,
    description: row.description ?? undefined,
    scope: row.scopeKey ? { key: row.scopeKey } : undefined,
    payload: row.payload as NotificationEventDecl['payload'],
    recipients: row.recipients as NotificationEventDecl['recipients'],
    defaults: (row.defaults ?? undefined) as NotificationEventDecl['defaults'],
  }
}

export async function getEventDecl(
  pool: Pool, org: string, key: string,
): Promise<NotificationEventDecl | null> {
  const { rows } = await pool.query<EventDeclRow>(
    `select org,namespace,key,version,title,description,scope_key as "scopeKey",
            payload_schema as payload, recipients, defaults, status,
            created_by as "createdBy", created_at as "createdAt", updated_at as "updatedAt"
       from notify.event_decl where org=$1 and key=$2 and status='active'`, [org, key])
  return rows[0] ? toDecl(rows[0]) : null
}

export async function listEventDecls(
  pool: Pool, org: string, namespace?: string,
): Promise<NotificationEventDecl[]> {
  const { rows } = await pool.query<EventDeclRow>(
    `select org,namespace,key,version,title,description,scope_key as "scopeKey",
            payload_schema as payload, recipients, defaults, status,
            created_by as "createdBy", created_at as "createdAt", updated_at as "updatedAt"
       from notify.event_decl
      where org=$1 and status='active'
        and ($2::text is null or namespace=$2)
      order by key`, [org, namespace ?? null])
  return rows.map(toDecl)
}

export type UpsertEventDeclResult =
  | { ok: true; created: boolean; version: number }
  | { ok: false; reason: 'schema_breaking'; issues: string[] }

/**
 * 幂等 upsert 事件声明。
 * 已存在 ⇒ 做**只增不改** diff；破坏性变更返回 `schema_breaking`，要求换新 key。
 */
export async function upsertEventDecl(
  pool: Pool,
  org: string,
  namespace: string,
  decl: NotificationEventDecl,
  actor: string,
): Promise<UpsertEventDeclResult> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const { rows } = await client.query<EventDeclRow>(
      `select org,namespace,key,version,title,description,scope_key as "scopeKey",
              payload_schema as payload, recipients, defaults, status,
              created_by as "createdBy", created_at as "createdAt", updated_at as "updatedAt"
         from notify.event_decl where org=$1 and key=$2 for update`, [org, decl.key])
    const old = rows[0]
    if (old) {
      const issues = diffAgentEventDecl(toDecl(old), decl)
      if (issues.length > 0) {
        await client.query('rollback')
        return { ok: false, reason: 'schema_breaking', issues }
      }
      const version = old.version + 1
      await client.query(
        `update notify.event_decl set
           version=$4, title=$5, description=$6, scope_key=$7,
           payload_schema=$8::jsonb, recipients=$9::jsonb, defaults=$10::jsonb,
           status='active', updated_at=now()
         where org=$1 and key=$2 and namespace=$3`,
        [org, decl.key, namespace, version, decl.title, decl.description ?? null,
         decl.scope?.key ?? null, JSON.stringify(decl.payload), JSON.stringify(decl.recipients),
         decl.defaults === undefined ? null : JSON.stringify(decl.defaults)],
      )
      await client.query('commit')
      return { ok: true, created: false, version }
    }

    await client.query(
      `insert into notify.event_decl
         (org,namespace,key,version,title,description,scope_key,payload_schema,recipients,defaults,created_by)
       values ($1,$2,$3,1,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10)`,
      [org, namespace, decl.key, decl.title, decl.description ?? null, decl.scope?.key ?? null,
       JSON.stringify(decl.payload), JSON.stringify(decl.recipients),
       decl.defaults === undefined ? null : JSON.stringify(decl.defaults), actor],
    )
    await client.query('commit')
    return { ok: true, created: true, version: 1 }
  } catch (e) {
    await client.query('rollback').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

export type RuleHistoryEntry = {
  auditId: number
  at: string
  actor: string
  action: string
  complete: boolean
  snapshot: RuleSnapshot | null
}

export const RULE_WRITE_ACTIONS = [
  'rule.upsert', 'rule.enabled', 'rule.restore',
  'mcp.propose_rule', 'mcp.update_rule', 'mcp.set_rule_enabled',
  'agent.rule.upsert',
] as const

function isRuleSnapshot(v: unknown): v is RuleSnapshot {
  if (typeof v !== 'object' || v === null) return false
  const x = v as Record<string, unknown>
  return typeof x.id === 'string' && typeof x.eventKey === 'string'
    && typeof x.scope === 'string'
    && Array.isArray(x.channels) && typeof x.enabled === 'boolean'
    && typeof x.templateKey === 'string' && typeof x.recipientKey === 'string'
    && (x.recipientLiteral === null || Array.isArray(x.recipientLiteral))
    && (x.recipientDepts === null || Array.isArray(x.recipientDepts))
    && (x.cooldownMinutes === null || typeof x.cooldownMinutes === 'number')
    && (x.origin === 'manual' || x.origin === 'derived')
}

function toHistoryEntry(r: {
  id: string | number; actor: string; action: string
  detail: Record<string, unknown> | null; created_at: Date
}): RuleHistoryEntry {
  const snap = r.detail?.snapshot
  const ok = isRuleSnapshot(snap)
  return {
    auditId: Number(r.id),
    at: r.created_at.toISOString(),
    actor: r.actor,
    action: r.action,
    complete: ok,
    snapshot: ok ? snap : null,
  }
}

export async function listRuleHistory(
  pool: Pool, org: string, ruleId: string, limit = 50,
): Promise<RuleHistoryEntry[]> {
  const raw = Math.trunc(limit)
  const n = Math.min(Math.max(Number.isFinite(raw) ? raw : 50, 1), 100)
  const { rows } = await pool.query(
    `select id,actor,action,detail,created_at from notify.audit
      where org=$1 and target=$2 and action = any($3::text[])
      order by created_at desc, id desc limit $4`,
    [org, ruleId, [...RULE_WRITE_ACTIONS], n])
  return rows.map(toHistoryEntry)
}

export async function getRuleAuditSnapshot(
  pool: Pool, org: string, ruleId: string, auditId: number,
): Promise<RuleHistoryEntry | null> {
  const { rows } = await pool.query(
    `select id,actor,action,detail,created_at from notify.audit
      where org=$1 and target=$2 and id=$3
        and action = any($4::text[]) limit 1`,
    [org, ruleId, auditId, [...RULE_WRITE_ACTIONS]])
  return rows[0] ? toHistoryEntry(rows[0]) : null
}
