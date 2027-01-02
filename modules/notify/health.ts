// health.ts — 通知健康判定（纯函数 + 查询；scripts/notify-health.mjs 只是 CLI 薄壳）。
import type { Pool } from 'pg'

export type Health = {
  dead: number
  /**
   * 未处置的 dead（`acknowledged_at is null`，#3105）：处置（ack）或重试之后不再计入。
   * 其中「永久性失败」（重投永远不会成功：收件人 OpenID 无效 / 模板缺配 / 用户拒收）——
   * **不参与判红**（按去重收件人数判规模，见 `deadPermanentRecipients`）。
   */
  deadPermanent: number
  /**
   * 未处置永久死信的**去重收件人数**（2026-12-28，#3342）：同一批不活跃公众号用户会产生很多条
   * 43004 死信，但只涉及少数人，不是系统性配置问题。按人数判规模，行数只作展示。
   */
  deadPermanentRecipients: number
  /**
   * 其中「配置缺口」（规则选了模板渲染不了的通道 / 通道地址解析不出 / 模板 ID 未配）——
   * 同样**不参与判红**（2026-12-04）：它们说的是「配置/收件人数据」不对，不是「现在投不出去」。
   * 仍逐次打印；成规模（> `DEAD_CONFIG_LIMIT`）才判红。
   */
  deadConfig: number
  stale: number
  workers: number
  oldestPendingSeconds: number
  failedLastHour: number
  channelErrors: number
  /** 最近 1 小时：配了规则却解析不出收件人的事件数（配置错误 ⇒ 直接判红） */
  eventsNoRecipients: number
  /** 最近 1 小时：有收件人但通道全停用的事件数（同上） */
  eventsNoChannel: number
  /** 最近 1 小时：事件声明或模板缺失（阈值判红，模板轮换期可能短暂出现） */
  eventsInvalid: number
  /**
   * 最近 1 小时：规则的所有通道都被 skipped（无地址 / 无内容）⇒ **这个事件一条都没发出去**。
   * 与 `no_channel`（没配通道）不同，这是「配了但落不到具体地址/模板」的真配置错误 ⇒ 判红。
   */
  eventsUndeliverable: number
}

/** 近 1 小时失败条数超过它 ⇒ 判不健康（与 dead/积压/心跳并列） */
export const FAILED_LAST_HOUR_LIMIT = 50

/**
 * `dead` 没有「统计窗口」（2026-12-04 起，#3105）——只看**未处置**的（`acknowledged_at is null`）。
 *
 * 旧做法是 7 天时间窗口：一条两周前的历史失败不再把健康面按红。但窗口是**用时间掩盖状态缺失**——
 * 实测 15 条 11-28 的配置缺口红到窗口结束就「自愈」，问题本身没人修。现在的口径：
 *   · 未处置的 dead 无论多老都算（健康面回答「还有没有没人认领的死信」）；
 *   · 处置（ack，带说明）或重试（重新入队）之后才不计；
 *   · 上线前的历史 dead 由迁移 021 一次性标 `system/legacy`，不会一上线就全部按红。
 * retention 也不删未处置的 dead（保留期不能替人抹掉未认领的故障）。
 */

/**
 * 「永久性失败」的识别式（`notify.delivery.last_error`）。
 *
 * 为什么要把 dead 拆成两类（2026-11-28）：`dead` 里混着两种完全不同的东西——
 *   · **可重试耗尽**（超时/5xx/限流打满）：说明「现在投不出去」，是健康面该报的；
 *   · **永久性失败**（`errcode 40003` 收件人 OpenID 无效、`模板未配置 template_id`、渠道判 permanent）：
 *     重投一万次也不会成功，它说的是**收件人数据/模板配置**有问题，不是投递能力有问题。
 * 混在一起判的后果是实测的：4 条永久失败把 health 按红 7 天（`DEAD_WINDOW_DAYS` 只是把红推迟，
 * 不是解决），一天 288 条 job_run 全红 ⇒ **告警疲劳**，真故障反而看不见。
 * ⇒ 永久性失败仍**逐次打印**（可见），但只有当它**成规模**（去重收件人数超此上限）才判红——
 *    那时才是系统性配置问题。按行数判的后果（2026-12-28，#3342）：75 条 43004 死信只来自 8 个
 *    不活跃公众号用户，却把 notify-worker 按红 9 天；同一批人重复产生死信，行数只会越滚越大。
 */
export const DEAD_PERMANENT_PATTERN = 'errcode (40003|40013|42001|43004|48001)|permanent error|模板未配置 template_id|user refuse to accept the msg'

/** 未处置永久死信的去重收件人数超过它 ⇒ 判红（少数不活跃用户是数据问题，人数成规模才是系统性问题） */
export const DEAD_PERMANENT_RECIPIENT_LIMIT = 50

/**
 * 「配置缺口」的识别式（2026-12-04，#3074 后续）：`missing_channel:wechat_oa`（规则选了模板
 * 渲染不了的通道）、`missing_channel_address`（收件人没有该通道地址）、`template_id_missing`
 * （模板 ID 未配）。它们**重试一万次也不会成功**，但也不是投递能力故障——是配置/数据要修。
 *
 * 不把它们算进「可重试耗尽」的后果实测过：15 条 11-28 的配置缺口把 `notify.health` 按红到
 * 7 天窗口结束（attempts=0，failedLastHour=0），一天 288 条 job_run 全红 ⇒ 告警疲劳。
 */
export const DEAD_CONFIG_PATTERN = 'missing_channel|template_id_missing'

/** 配置缺口超过它 ⇒ 判红（成规模 = 系统性配置问题） */
export const DEAD_CONFIG_LIMIT = 50

/** invalid 事件的容忍上限（模板轮换期会短暂出现，给一点余量） */
export const EVENTS_INVALID_LIMIT = 5

/** 1 = 不健康（窗口内有 dead / pending 超 10min / 无 worker 心跳 / 近 1 小时失败过多），0 = 干净 */
export function healthVerdict(h: Health): 0 | 1 {
  // 只看「可重试耗尽」那部分 dead：永久性失败（40003 / 模板缺配）与配置缺口（通道/地址）
  // 各自按规模判，见 DEAD_PERMANENT_* / DEAD_CONFIG_*。
  if (h.dead - h.deadPermanent - h.deadConfig > 0 || h.stale > 0 || h.workers === 0) return 1
  if (h.deadPermanentRecipients > DEAD_PERMANENT_RECIPIENT_LIMIT) return 1
  if (h.deadConfig > DEAD_CONFIG_LIMIT) return 1
  if (h.failedLastHour > FAILED_LAST_HOUR_LIMIT) return 1
  // 零收件人 / 零通道是**配置错误**，不是流量波动 ⇒ 一个也算红（不给阈值）
  if (h.eventsNoRecipients > 0 || h.eventsNoChannel > 0) return 1
  // 全通道 skipped = 这个人一条都没收到，是真配置错误（缺地址/缺模板内容）⇒ 一个也算红。
  if (h.eventsUndeliverable > 0) return 1
  if (h.eventsInvalid > EVENTS_INVALID_LIMIT) return 1
  return 0
}

export async function checkHealth(pool: Pool): Promise<Health> {
  const { rows } = await pool.query(`-- org-exempt: 健康统计（运维视角）：跨租户聚合投递/事件/通道健康，通知 worker 是平台级进程
    select
      (select count(*)::int from notify.delivery
        where status='dead' and acknowledged_at is null) as dead,
      (select count(*)::int from notify.delivery
        where status='dead' and acknowledged_at is null
          and coalesce(last_error,'') ~ '${DEAD_PERMANENT_PATTERN}') as "deadPermanent",
      (select count(distinct coalesce(recipient,''))::int from notify.delivery
        where status='dead' and acknowledged_at is null
          and coalesce(last_error,'') ~ '${DEAD_PERMANENT_PATTERN}') as "deadPermanentRecipients",
      (select count(*)::int from notify.delivery
        where status='dead' and acknowledged_at is null
          and coalesce(last_error,'') ~ '${DEAD_CONFIG_PATTERN}') as "deadConfig",
      (select count(*)::int from notify.delivery
        where status='pending' and created_at < now()-interval '10 minutes') as stale,
      (select count(*)::int from notify.worker_heartbeat
        where beat_at > now()-interval '2 minutes') as workers,
      (select coalesce(max(extract(epoch from now()-created_at)),0)::int from notify.delivery
        where status='pending') as "oldestPendingSeconds",
      (select count(*)::int from notify.delivery
        where status='failed' and updated_at > now()-interval '1 hour') as "failedLastHour",
      (select count(*)::int from notify.channel where health like 'error%') as "channelErrors",
      (select count(*)::int from notify.event
        where status='no_recipients' and created_at > now()-interval '1 hour') as "eventsNoRecipients",
      (select count(*)::int from notify.event
        where status='no_channel' and created_at > now()-interval '1 hour') as "eventsNoChannel",
      (select count(*)::int from notify.event
        where status='invalid' and created_at > now()-interval '1 hour') as "eventsInvalid",
      (select count(*)::int from notify.event
        where status='undeliverable' and created_at > now()-interval '1 hour') as "eventsUndeliverable"`)
  return rows[0] as Health
}
