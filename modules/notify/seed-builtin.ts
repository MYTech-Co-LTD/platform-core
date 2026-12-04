// seed-builtin.ts — 内置模板 / 默认通道 / 默认规则的开通 seed（幂等）。
// 正典：docs/superpowers/specs/2026-10-27-notification-infrastructure-design.md §5.4
// - 模板：按 (key, body_hash) 去重；hash 变了才追加 revision 并移动 published_revision。
// - 通道：do nothing（租户后续可改；seed 不覆盖租户配置）。
// - 规则：derived upsert；NOTIFY_APPROVERS__<ORG> 配了就 upsert manual literal 规则（manual 优先）。
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { orgEnvKeyFor } from './domain/org-env'
import { BUILTIN_TEMPLATES } from './templates/builtin'

export type SeedStats = {
  tenants: number
  templates: number
  channels: number
  rules: number
}

const EVENT = 'aftersales.employee_approval.pending'
const TEMPLATE = 'aftersales_employee_approval_pending'
const CHANNELS = ['wecom_default', 'inapp_default']

/** 模板内容键（provider）→ 默认通道 id（seed 建的三个默认通道）。 */
const PROVIDER_CHANNEL: Record<string, string> = {
  wecom_chat: 'wecom_default',
  in_app: 'inapp_default',
  wechat_oa: 'wechat_default',
}

/**
 * **规则通道从模板实际能渲染的通道派生**（2026-12-04，#3074 后续）。
 *
 * 旧写法把 `wechat_default` 写死在 aftersales 的规则里，但 `employee_approval.decided`
 * 的模板刻意只有 `in_app`（公众号内容待运营建模板后补）⇒ 渲染期 `missing_channel:wechat_oa`
 * ⇒ 每条 decided 事件死两行 dead（attempts=0），健康面红 7 天。
 * 「通道未建时 worker 跳过」的假设在通道建成后失效——规则与模板的能力必须同源。
 */
function channelsForTemplate(key: string): string[] {
  const tpl = BUILTIN_TEMPLATES.find((t) => t.key === key)
  const providers = Object.keys(tpl?.contents ?? {})
  const out = providers
    .map((p) => PROVIDER_CHANNEL[p])
    .filter((c): c is string => c !== undefined)
  // 模板 key 拼错/没有可投递通道 ⇒ 响亮失败（规则选不到通道比静默只发 in_app 更安全）。
  if (out.length === 0) throw new Error(`seed-builtin: 模板 ${key} 不存在或没有可投递通道`)
  return out
}

export async function seedBuiltin(
  pool: Pool,
  env: NodeJS.ProcessEnv,
  orgs: string[],
): Promise<SeedStats> {
  // B1：模块不读 platform schema；租户清单由 scripts/notify-seed-builtin.mjs 查好注入
  //
  // ⚠️ 派生规则 upsert 的冲突分支**不改 enabled**（#2285）：启停是操作者的显式决定，
  // 与模板 fork（N0.5）同一原则——seed 只维护契约内容（template_key/channels），
  // 不覆盖人工状态；否则每次部署都会把「停用未使用模块」重新打开。
  const targets = orgs

  let templates = 0
  let channels = 0
  let rules = 0

  for (const org of targets) {
    for (const tpl of BUILTIN_TEMPLATES) {
      // 租户发布过 = 已 fork（origin='tenant'）。seed 不再碰：正文/revision/published_revision
      // 都不动，避免「租户改好的文案被下一次内置模板更新静默顶掉」。
      const owned = await pool.query<{ origin: string }>(
        'select origin from notify.template where org=$1 and key=$2', [org, tpl.key])
      if (owned.rows[0]?.origin === 'tenant') continue

      const hash = createHash('sha256')
        .update(JSON.stringify(tpl.contents))
        .digest('hex')
        .slice(0, 16)

      const ins = await pool.query(
        `insert into notify.template(org,key,name,event_key,status,origin,published_revision,created_by)
         values ($1,$2,$3,$4,'published','builtin',1,'system')
         on conflict (org,key) do nothing`,
        [org, tpl.key, tpl.name, tpl.eventKey],
      )
      templates += ins.rowCount ?? 0

      const exists = await pool.query(
        'select 1 from notify.template_revision where org=$1 and key=$2 and body_hash=$3',
        [org, tpl.key, hash],
      )
      if (exists.rows.length === 0) {
        const max = await pool.query<{ max: number }>(
          'select coalesce(max(revision),0)::int as max from notify.template_revision where org=$1 and key=$2',
          [org, tpl.key],
        )
        const next = Number(max.rows[0]!.max) + 1
        await pool.query(
          `insert into notify.template_revision
             (org,key,revision,contents,body_hash,review_status,created_by,approved_by,approved_at)
           values ($1,$2,$3,$4::jsonb,$5,'approved','system','system',now())`,
          [org, tpl.key, next, JSON.stringify(tpl.contents), hash],
        )
        await pool.query(
          'update notify.template set published_revision=$3, updated_at=now() where org=$1 and key=$2',
          [org, tpl.key, next],
        )
      }
    }

    const fallback = env[orgEnvKeyFor('WECOM_ADDRESS_FALLBACK', org)] === 'casdoor_name'
      ? 'casdoor_name'
      : 'none'
    const chIns = await pool.query(
      `insert into notify.channel(org,id,provider,enabled,config,secret_refs,created_by)
       values ($1,'wecom_default','wecom_chat',true,jsonb_build_object('address_fallback',$3::text),
               jsonb_build_object('bridge_url',$2::text),'system')
       on conflict (org,id) do nothing`,
      [org, orgEnvKeyFor('WECOM_BRIDGE_URL', org), fallback],
    )
    channels += chIns.rowCount ?? 0

    const inapp = await pool.query(
      `insert into notify.channel(org,id,provider,enabled,config,secret_refs,created_by)
       values ($1,'inapp_default','in_app',true,'{}'::jsonb,'{}'::jsonb,'system')
       on conflict (org,id) do nothing`,
      [org],
    )
    channels += inapp.rowCount ?? 0

    const derived = await pool.query(
      `insert into notify.rule
         (org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by)
       values ($1,$2,true,$3,'*','approvers',$4,$5::text[],'derived','system')
       on conflict (org,id) do update set template_key=excluded.template_key,
         recipient_key=excluded.recipient_key,
         channels=excluded.channels`,
      // 公众号（#2805/#2817）：审批通知也走 wechat_oa——**按模板实际内容派生**（见 channelsForTemplate）
      [org, `derived:aftersales:${EVENT}:*`, EVENT, TEMPLATE, channelsForTemplate(TEMPLATE)],
    )
    rules += derived.rowCount ?? 0

    // 集成健康 STALE 的派生规则（spec 2026-10-31 §2.4）：收件人 = 持 tenant:admin 的人；
    // **只走 in_app**——企微通道本身可能正是坏掉的那一个，用坏通道报坏消息是自欺。
    // 这也是变异验证的观察面：行会落到 notify.inbox / delivery。
    const staleRule = await pool.query(
      `insert into notify.rule
         (org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by)
       values ($1,$2,true,$3,'*','admins',$4,'{inapp_default}'::text[],'derived','system')
       on conflict (org,id) do update set template_key=excluded.template_key,
         recipient_key=excluded.recipient_key,
         channels=excluded.channels`,
      [org, 'derived:notify:notify.integration.stale:*', 'notify.integration.stale', 'notify_integration_stale'],
    )
    rules += staleRule.rowCount ?? 0

    // N3：agent 外发规则待审批 ⇒ 通知持 notify:publish 的人；只走 in_app。
    const approvalRule = await pool.query(
      `insert into notify.rule
         (org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by)
       values ($1,'derived:notify:notify.approval.pending:*',true,'notify.approval.pending','*','admins','notify_approval_pending','{inapp_default}'::text[],'derived','system')
       on conflict (org,id) do update set template_key=excluded.template_key,
         recipient_key=excluded.recipient_key,
         channels=excluded.channels`,
      [org],
    )
    rules += approvalRule.rowCount ?? 0

    // 指标定义变更（spec 2026-11-01 §10.4 D6）：L2 草稿确认生效 ⇒ 看数人（持 data:query）
    // 得知道口径变了。收件人 kind=scope_holders(scope=data:query)，与事件声明（modules/data
    // 的 manifest notifications.events）的 recipients/defaults 三者必须同描——
    // 「事件声明 + 模板 + 派生规则」是一根链，改任何一节要三处一起动。
    const metricRule = await pool.query(
      `insert into notify.rule
         (org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by)
       values ($1,$2,true,$3,'*','viewers',$4,'{inapp_default}'::text[],'derived','system')
       on conflict (org,id) do update set template_key=excluded.template_key,
         recipient_key=excluded.recipient_key,
         channels=excluded.channels`,
      [org, 'derived:data:data.metric.definition.changed:*', 'data.metric.definition.changed', 'data_metric_definition_changed'],
    )
    rules += metricRule.rowCount ?? 0

    // 定时任务生命周期（W6-P4a）：收件人 = 持 tenant:admin 的租户管理员；只走 in_app
    // （通道本身可能就是坏掉的那一个）。三处同描：模块声明 ⇔ 模板 ⇔ 本派生规则。
    for (const [event, template] of [
      ['jobs.job.failed', 'jobs_job_failed'],
      ['jobs.job.timeout', 'jobs_job_timeout'],
      ['jobs.job.dead', 'jobs_job_dead'],
    ] as const) {
      const jobRule = await pool.query(
        `insert into notify.rule
           (org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by)
         values ($1,$2,true,$3,'*','admins',$4,'{inapp_default}'::text[],'derived','system')
         on conflict (org,id) do update set template_key=excluded.template_key,
           channels=excluded.channels`,
        [org, `derived:jobs:${event}:*`, event, template],
      )
      rules += jobRule.rowCount ?? 0
    }

    // 售后回执/结果（#2805）：收件人 = 事件 payload 里的 `user`（提交人本人 openid，kind=field）。
    // 「事件声明 + 模板 + 派生规则」三处同描；公众号通道**不预置**——建成后由运营把
    // `wechat_default` 加进本条规则（defaults 里塞不存在的通道名会让事件整体 no_channel）。
    for (const [event, template, recipientKey] of [
      ['aftersales.ticket.submitted', 'aftersales_ticket_submitted', 'submitter'],
      ['aftersales.ticket.processed', 'aftersales_ticket_processed', 'submitter'],
      ['aftersales.employee_approval.decided', 'aftersales_employee_approval_decided', 'applicant'],
    ] as const) {
      const asRule = await pool.query(
        `insert into notify.rule
           (org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by)
         -- 工单回执/结果也走公众号（#2805）：收件人是 payload.user（提交人或该店全体员工）
         -- ⚠️ 通道**按模板实际内容派生**：decided 的模板只有 in_app（公众号内容待补），
         --    写死 wechat_default 会让每条事件渲染失败（#3074 后续的 15 条 dead 根因）。
         values ($1,$2,true,$3,'*',$4,$5,$6::text[],'derived','system')
         on conflict (org,id) do update set template_key=excluded.template_key,
           channels=excluded.channels`,
        [org, `derived:aftersales:${event}:*`, event, recipientKey, template, channelsForTemplate(template)],
      )
      rules += asRule.rowCount ?? 0
    }

    // 业务监控（Wave 7 V1）：收件人 = 事件 payload 里的 `to`（监控自己的收件人，kind=field）。
    // 「事件声明 + 模板 + 派生规则」三处同描；投递期复判在 tick 里做（越权者不入 `to`）。
    for (const [event, template] of [
      ['data.monitor.fired', 'data_monitor_fired'],
      ['data.monitor.resolved', 'data_monitor_resolved'],
      ['data.monitor.disabled', 'data_monitor_disabled'],
      ['data.monitor.suppressed', 'data_monitor_suppressed'],
    ] as const) {
      const monitorRule = await pool.query(
        `insert into notify.rule
           (org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by)
         values ($1,$2,true,$3,'*','watchers',$4,'{inapp_default}'::text[],'derived','system')
         on conflict (org,id) do update set template_key=excluded.template_key,
           channels=excluded.channels`,
        [org, `derived:data:${event}:*`, event, template],
      )
      rules += monitorRule.rowCount ?? 0
    }

    // 表单指派/催办（Wave 2.3）+ 收集轮次开轮/催办（件③ / #2707）：收件人 = 事件 payload 里的
    // `assignee`（recipients.assignee kind=field）⇒ 规则只写 recipient_key='assignee'，具体人由
    // 派发时按 payload 解析。三处同描：forms manifest events[].defaults ⇔ templates/builtin.ts ⇔
    // 本派生规则——漏一处 = dispatch `no_rules`（静默不进收件箱）。
    for (const [event, template] of [
      ['forms.form.assigned', 'forms_form_assigned'],
      ['forms.form.due_reminder', 'forms_form_due_reminder'],
      ['forms.collection.assigned', 'oa_collection_assigned'],
      ['forms.collection.due', 'oa_collection_due'],
    ] as const) {
      const formsRule = await pool.query(
        `insert into notify.rule
           (org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by)
         values ($1,$2,true,$3,'*','assignee',$4,$5::text[],'derived','system')
         on conflict (org,id) do update set template_key=excluded.template_key,
           channels=excluded.channels`,
        [org, `derived:forms:${event}:*`, event, template, CHANNELS],
      )
      rules += formsRule.rowCount ?? 0
    }

    // 目标达成日报（件② #2708 / C3）：收件人 = 持 `data:query` 的看数人（kind=scope_holders，
    // 见 forms manifest 的 recipients.viewers）⇒ 规则写 recipient_key='viewers'。
    // 三处同描：forms manifest ⇔ templates/builtin.ts ⇔ 本派生规则；漏一处 = no_rules 静默丢。
    const goalRule = await pool.query(
      `insert into notify.rule
         (org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by)
       values ($1,$2,true,$3,'*','viewers',$4,$5::text[],'derived','system')
       on conflict (org,id) do update set template_key=excluded.template_key,
         recipient_key=excluded.recipient_key,
         channels=excluded.channels`,
      [org, 'derived:forms:forms.goal.daily:*', 'forms.goal.daily', 'oa_goal_daily', CHANNELS],
    )
    rules += goalRule.rowCount ?? 0

    // OA 审批（P1 / #2363）：收件人档由 forms manifest 声明（approver=payload.assignee、
    // submitter=payload.submitter）⇒ 规则只写 recipient_key，具体人由派发时按 payload 解析。
    // awaiting 由 case-engine（external 生产者）发，decided 由平台回调发——两者都经本租户目录。
    for (const [event, template, recipient] of [
      ['forms.approval.awaiting', 'oa_approval_awaiting', 'approver'],
      ['forms.approval.decided', 'oa_approval_decided', 'submitter'],
    ] as const) {
      const oaRule = await pool.query(
        `insert into notify.rule
           (org,id,enabled,event_key,scope,recipient_key,template_key,channels,origin,created_by)
         values ($1,$2,true,$3,'*',$4,$5,$6::text[],'derived','system')
         on conflict (org,id) do update set template_key=excluded.template_key,
           channels=excluded.channels`,
        [org, `derived:forms:${event}:*`, event, recipient, template, CHANNELS],
      )
      rules += oaRule.rowCount ?? 0
    }

    const names = (env[orgEnvKeyFor('NOTIFY_APPROVERS', org)] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (names.length > 0) {
      const manual = await pool.query(
        `insert into notify.rule
           (org,id,enabled,event_key,scope,recipient_key,recipient_literal,template_key,channels,origin,created_by)
         values ($1,$2,true,$3,'*','approvers_manual',$4::text[],$5,$6::text[],'manual','system')
         on conflict (org,id) do update set recipient_literal=excluded.recipient_literal,
           template_key=excluded.template_key, channels=excluded.channels, enabled=true`,
        [org, `manual:aftersales:${EVENT}:*`, EVENT, names, TEMPLATE, CHANNELS],
      )
      rules += manual.rowCount ?? 0
    }
  }

  return { tenants: targets.length, templates, channels, rules }
}
