// routes/dictionary.ts — 售后选项字典（2026-12-10）。
//
// 管理端：GET /dictionaries（全部键）/ PUT /dictionaries/:key（整体替换 + 审计）
// 访客端：GET /guest/dictionaries?keys=damage_reason —— **只开放报损原因**；
//         提报规范性 / 损耗类别是处理环节的内部标注，门店侧不可见。
import { z } from 'zod'
import {
  DICT_DEFS, DICT_KEYS, assertDictKey, listDict, listDicts, replaceDict,
} from '../domain/dictionary'
import type { DictItem, DictKey } from '../domain/dictionary'
import type { ModuleHono, RouteCtx } from './context'

const ItemBody = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  label: z.string().trim().min(1).max(50),
  enabled: z.boolean().optional(),
})
const PutBody = z.object({ items: z.array(ItemBody).max(200) })

const KEY_SET = new Set<string>(DICT_KEYS)
/** 访客可读的字典键（白名单）：只放提单要用到的。 */
const GUEST_KEYS = new Set<string>(['damage_reason'])

export function registerDictionary(r: ModuleHono, ctx: RouteCtx): void {
  r.get('/dictionaries', async (c) => {
    const org = c.get('identity').orgId
    const dictionaries = await listDicts(ctx.pool, org)
    return c.json({
      dictionaries,
      defs: Object.fromEntries(DICT_KEYS.map((k) => [k, { label: DICT_DEFS[k].label, multi: DICT_DEFS[k].multi }])),
    })
  })

  r.put('/dictionaries/:key', async (c) => {
    const org = c.get('identity').orgId
    const keyRaw = c.req.param('key')
    if (!KEY_SET.has(keyRaw)) return c.json({ error: 'INVALID_DICT_KEY' }, 404)
    const key = keyRaw as DictKey

    const parsed = PutBody.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: 'INVALID_BODY' }, 400)
    try {
      const { items } = await replaceDict(ctx.pool, org, key, parsed.data.items, c.get('identity').userId)
      return c.json({ items })
    } catch (e) {
      const err = e as { error?: string; message?: string }
      if (err?.error === 'INVALID_DICT_ITEM') return c.json({ error: err.error, message: err.message }, 400)
      throw e
    }
  })

  r.get('/guest/dictionaries', async (c) => {
    const org = c.get('identity').orgId
    const keys = (c.req.query('keys') ?? '')
      .split(',').map((s) => s.trim()).filter((s) => GUEST_KEYS.has(s))
    const out: Record<string, DictItem[]> = {}
    for (const k of keys) {
      const items = await listDict(ctx.pool, org, k as DictKey)
      out[k] = items.filter((x) => x.enabled)
    }
    return c.json({ dictionaries: out })
  })
}

export { assertDictKey }
