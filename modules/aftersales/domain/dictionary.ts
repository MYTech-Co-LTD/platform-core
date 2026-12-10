// domain/dictionary.ts — 售后选项字典（2026-12-10）。
//
// 三个字典键：
//   · damage_reason      报损原因（移动端快捷标签，多选；业务行存文本）
//   · submission_quality 售后提报规范性（处理弹窗单选；工单存 code）
//   · loss_category      损耗类别（处理弹窗单选，选填；工单存 code + 名称快照）
//
// 口径：
//   · 项 = code（稳定）+ label（可改）+ enabled；停用不删除 ⇒ 被引用过的项老单仍可读。
//   · 某键没有任何行 ⇒ 回代码默认值（不写库；避免建租户时写种子）。
//   · 按 org 隔离；唯一键 (org, dict_key, code)。
import type { Pool } from 'pg'
import { writeAudit } from './audit'

export const DICT_KEYS = ['damage_reason', 'submission_quality', 'loss_category'] as const
export type DictKey = (typeof DICT_KEYS)[number]

export interface DictItem {
  code: string
  label: string
  sort: number
  enabled: boolean
}

interface DictDef {
  label: string
  /** 业务行是否多选（报损原因用「、」拼接） */
  multi: boolean
  defaults: Array<{ code: string; label: string }>
}

export const DICT_DEFS: Record<DictKey, DictDef> = {
  damage_reason: {
    label: '报损原因',
    multi: true,
    defaults: [
      { code: 'crush', label: '压伤' },
      { code: 'rot', label: '腐烂' },
      { code: 'expired', label: '过期' },
      { code: 'broken', label: '破损' },
      { code: 'shortage', label: '少件' },
    ],
  },
  // 默认 code 与迁移 013 的历史枚举一致 ⇒ 存量工单不需要回填。
  submission_quality: {
    label: '售后提报规范性',
    multi: false,
    defaults: [
      { code: 'normal', label: '正常提交' },
      { code: 'false_claim', label: '虚假报损' },
      { code: 'late', label: '逾期提报' },
      { code: 'duplicate', label: '重复提报' },
      { code: 'incomplete', label: '材料不完整' },
    ],
  },
  // 损耗类别是业务分类，不预置口径（由租户管理员按自己的损耗 taxonomy 维护）。
  loss_category: { label: '损耗类别', multi: false, defaults: [] },
}

const CODE_RE = /^[A-Za-z0-9_-]{1,64}$/
const MAX_LABEL = 50

function isDictKey(k: string): k is DictKey {
  return (DICT_KEYS as readonly string[]).includes(k)
}

export function assertDictKey(k: string): DictKey {
  if (!isDictKey(k)) throw new Error(`INVALID_DICT_KEY:${k}`)
  return k
}

/** 读某键的生效项（含停用，调用方自己过滤）；没有行 ⇒ 默认值。 */
export async function listDict(db: { query: (sql: string, params?: unknown[]) => Promise<any> }, org: string, key: DictKey): Promise<DictItem[]> {
  const res = await db.query(
    `select code, label, sort, enabled
       from aftersales.dict_item
      where org = $1 and dict_key = $2
      order by sort, code`,
    [org, key],
  )
  const rows = res.rows as Array<{ code: string; label: string; sort: number; enabled: boolean }>
  if (rows.length === 0) {
    return DICT_DEFS[key].defaults.map((d, i) => ({ ...d, sort: i, enabled: true }))
  }
  return rows.map((r) => ({ code: r.code, label: r.label, sort: Number(r.sort), enabled: r.enabled }))
}

/** 多键一次读（控制台设置页用）。 */
export async function listDicts(db: { query: (sql: string, params?: unknown[]) => Promise<any> }, org: string): Promise<Record<DictKey, DictItem[]>> {
  const out = {} as Record<DictKey, DictItem[]>
  for (const key of DICT_KEYS) out[key] = await listDict(db, org, key)
  return out
}

/** 校验「code 在本租户字典里且启用」；空字典（回默认值）时按默认值判。 */
export async function isDictCodeEnabled(db: { query: (sql: string, params?: unknown[]) => Promise<any> }, org: string, key: DictKey, code: string): Promise<boolean> {
  const items = await listDict(db, org, key)
  return items.some((x) => x.code === code && x.enabled)
}

/** 查 code 的当前标签（含停用）；找不到回 null。历史工单展示用。 */
export async function dictLabelOf(db: { query: (sql: string, params?: unknown[]) => Promise<any> }, org: string, key: DictKey, code: string): Promise<string | null> {
  if (!code) return null
  const items = await listDict(db, org, key)
  return items.find((x) => x.code === code)?.label ?? null
}

export interface DictWriteError {
  error: string
  message?: string
}

/**
 * 整体替换某键的项（upsert + 停用缺席项）。
 * - `code` 缺省时服务端生成（新项）；已有项按 code 匹配。
 * - 同键内 label 不得重复（大小写不敏感）；label 去空白、≤50。
 * - 审计与写入同事务：detail 记前后快照（只含 code/label/enabled，不含敏感信息）。
 */
export async function replaceDict(
  pool: Pool,
  org: string,
  key: DictKey,
  incoming: Array<{ code?: string; label: string; enabled?: boolean }>,
  actor: string,
): Promise<{ items: DictItem[] }> {
  assertDictKey(key)
  const before = await listDict(pool, org, key)
  const seenCodes = new Set<string>()
  const seenLabels = new Set<string>()
  const items: DictItem[] = incoming.map((x, i) => {
    const label = String(x.label ?? '').trim()
    if (!label) throw { error: 'INVALID_DICT_ITEM', message: '选项名称不能为空' } satisfies DictWriteError
    if (label.length > MAX_LABEL) throw { error: 'INVALID_DICT_ITEM', message: `选项名称最多 ${MAX_LABEL} 字` } satisfies DictWriteError
    const labelKey = label.toLowerCase()
    if (seenLabels.has(labelKey)) throw { error: 'INVALID_DICT_ITEM', message: `选项名称重复：${label}` } satisfies DictWriteError
    seenLabels.add(labelKey)
    // 浏览器端也会 import 本文件的常量（console 设置页）⇒ 不能用 node:crypto；
    // code 只要求同键内唯一，不是安全凭据，时间戳 + 随机尾足够。
    const code = x.code ? String(x.code).trim()
      : `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    if (!CODE_RE.test(code)) throw { error: 'INVALID_DICT_ITEM', message: `选项编码不合法：${code}` } satisfies DictWriteError
    if (seenCodes.has(code)) throw { error: 'INVALID_DICT_ITEM', message: `选项编码重复：${code}` } satisfies DictWriteError
    seenCodes.add(code)
    return { code, label, sort: i, enabled: x.enabled !== false }
  })

  const client = await pool.connect()
  try {
    await client.query('begin')
    for (const it of items) {
      await client.query(
        `insert into aftersales.dict_item(org, dict_key, code, label, sort, enabled)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (org, dict_key, code) do update
            set label = excluded.label, sort = excluded.sort, enabled = excluded.enabled, updated_at = now()`,
        [org, key, it.code, it.label, it.sort, it.enabled],
      )
    }
    // 默认项从未落库时，第一次编辑也要把「没被保留的默认项」落成停用行——
    // 否则老工单的 code 以后找不到标签（默认值只在「整键无行」时才回）。
    for (const d of DICT_DEFS[key].defaults) {
      if (seenCodes.has(d.code)) continue
      await client.query(
        `insert into aftersales.dict_item(org, dict_key, code, label, sort, enabled)
         values ($1, $2, $3, $4, 999, false)
         on conflict (org, dict_key, code) do update set enabled = false, updated_at = now()`,
        [org, key, d.code, d.label],
      )
    }
    // 缺席的旧项只停用不删除（历史工单仍可能引用它的 code）。
    await client.query(
      `update aftersales.dict_item
          set enabled = false, updated_at = now()
        where org = $1 and dict_key = $2 and not (code = any($3::text[]))`,
      [org, key, items.map((x) => x.code)],
    )
    await writeAudit(client, {
      org, actor, action: 'dict.update', target: key,
      detail: { before: before.map((x) => ({ code: x.code, label: x.label, enabled: x.enabled })), after: items.map((x) => ({ code: x.code, label: x.label, enabled: x.enabled })) },
    })
    await client.query('commit')
  } catch (e) {
    await client.query('rollback').catch(() => {})
    throw e
  } finally {
    client.release()
  }
  return { items }
}
