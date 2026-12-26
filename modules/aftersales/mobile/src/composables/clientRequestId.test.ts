/**
 * `clientRequestId` 三条语义里**提交这一侧**的两条（轮换 / 失败不轮换），加上 payload 的收窄，
 * 与 Task 5 的 shim 单测互补：那边钉「键怎么存/怎么取」，这边钉「什么时候轮换」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { after_sales_work_order } from '@/shims/wuji-data'
import { currentClientRequestId } from '@/shims/client-request-id'
import { useWorkOrderSubmit } from './useWorkOrderSubmit'

vi.mock('@/shims/wuji-data', () => ({ after_sales_work_order: { create: vi.fn(), settlementOrders: vi.fn() } }))
vi.mock('@wujibase/wuji', () => ({ Message: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() } }))

const create = vi.mocked(after_sales_work_order.create)

const ctx = (attachments: { value: unknown[] } = { value: [] }) =>
  useWorkOrderSubmit({
    // #500 段③：建单挂原单——提交侧读「选中门店 + 选中结算单行（含所属单号）」
    selectedStore: { value: 'S01' },
    selectedLine: {
      value: { itemCode: 'I001', itemName: '测试商品', lineKey: '0', quantity: 30, priceMinor: 500, unitName: '箱', orderNo: 'MO3120992607050085' },
    },
    attachments,
  } as never)

beforeEach(() => {
  sessionStorage.clear()
  create.mockReset().mockResolvedValue({ id: 1, duplicated: false })
})

describe('clientRequestId 语义③（提交页）', () => {
  it('提交成功 ⇒ 幂等键被轮换（下一笔是新键，不会被判重）', async () => {
    const c = ctx()
    await c.submitWorkOrder()
    expect(create).toHaveBeenCalledTimes(1)
    expect(sessionStorage.getItem('aftersales.clientRequestId')).toBeNull()
    expect(currentClientRequestId()).not.toBe('')
  })

  it('提交失败 ⇒ **不**轮换（同一笔重试仍用同键，幂等才成立）', async () => {
    create.mockRejectedValue(new Error('boom'))
    const c = ctx()
    const key = currentClientRequestId()
    await c.submitWorkOrder()
    expect(sessionStorage.getItem('aftersales.clientRequestId')).toBe(key)
  })

  it('payload 只带域侧要的键：源侧的 order_number / damage_amount / related_order 一个都不发', async () => {
    const c = ctx()
    await c.submitWorkOrder()
    const payload = create.mock.calls[0][0] as unknown as Record<string, unknown>
    // 工单号与金额由**服务端**出（spec §2.2 ③ / §0.3）：前端算的会成为第二份公式。
    // #500 段③：挂原单四键（store_code/item_code/order_no/line_key）锁行，价由服务端冻结。
    expect(Object.keys(payload).sort()).toEqual([
      'damage_images',
      'damage_quantity',
      'damage_reason',
      'item_code',
      'line_key',
      'order_no',
      'store_code',
    ])
    expect(payload.order_no).toBe('MO3120992607050085')
    expect(payload.line_key).toBe('0')
    expect(payload).not.toHaveProperty('order_number')
    expect(payload).not.toHaveProperty('damage_amount')
    expect(payload).not.toHaveProperty('product_id')
  })

  it('只带**已完成**的附件（失败件不随单发送）', async () => {
    const attachments = {
      value: [
        { uploadStatus: 'completed', attachmentId: 11 },
        { uploadStatus: 'failed', attachmentId: 13 },
      ],
    }
    const c = ctx(attachments)
    await c.submitWorkOrder()
    const payload = create.mock.calls[0][0] as unknown as Record<string, unknown>
    expect(payload.damage_images).toEqual([{ uploadStatus: 'completed', attachmentId: 11 }])
  })

  it('还有附件在 uploading ⇒ 拦截提交、不发请求、不轮换幂等键（#3338）', async () => {
    const attachments = {
      value: [
        { uploadStatus: 'completed', attachmentId: 11 },
        { uploadStatus: 'uploading', attachmentId: 12 },
      ],
    }
    const c = ctx(attachments)
    const key = currentClientRequestId()
    await c.submitWorkOrder()
    expect(create).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('aftersales.clientRequestId')).toBe(key)
  })

  it('未选结算单行 ⇒ 不发请求、不轮换幂等键（fail 前置在客户端）', async () => {
    const c = useWorkOrderSubmit({
      selectedStore: { value: 'S01' },
      selectedLine: { value: null },
      attachments: { value: [] },
    } as never)
    await c.submitWorkOrder()
    expect(create).toHaveBeenCalledTimes(0)
    expect(sessionStorage.getItem('aftersales.clientRequestId')).toBeNull()
    expect(currentClientRequestId()).not.toBe('')
  })
})
