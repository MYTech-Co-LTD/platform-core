// deliveries.test.tsx — 投递页：只对 failed/dead 显示重试；dead 的处置（ack/close，#3105）
import '@testing-library/jest-dom/vitest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { message } from 'antd'

vi.mock('@platform/sdk/web', () => ({ platformFetch: vi.fn() }))

import DeliveriesTab from './deliveries'
import { fetchMock, json, routeFetch } from './test-util'

beforeEach(() => {
  cleanup()
  fetchMock.mockReset()
  vi.spyOn(message, 'success').mockImplementation(() => (() => {}) as never)
  vi.spyOn(message, 'error').mockImplementation(() => (() => {}) as never)
})

const base = {
  eventId: 'e1', eventKey: 'm.a.b', ruleId: 'r1', recipient: 'u1',
  channel: 'wecom_default', address: 'wecom-u1', templateKey: 't1', revision: 1,
  attempts: 2, isTest: false, lastError: '502', createdAt: '2026-10-27T00:00:00Z',
  ownerNamespace: null, acknowledgedAt: null, acknowledgedBy: null, resolution: null,
}

describe('DeliveriesTab', () => {
  it('只对 failed/dead 显示重试，重试发复合键', async () => {
    let retried: unknown = null
    routeFetch({
      'GET /api/modules/notify/deliveries': () => json({
        deliveries: [
          { ...base, status: 'failed' },
          { ...base, eventId: 'e2', status: 'sent', lastError: null },
        ],
      }),
      'GET /api/modules/notify/stats?sinceHours=24': () => json({
        stats: [{ namespace: null, events: 2, deliveries: 2, sent: 1, failed: 1, dead: 0, stalePending: 0 }],
      }),
      'POST /api/modules/notify/deliveries/retry': (init) => {
        retried = JSON.parse(String(init!.body))
        return json({ ok: true })
      },
    })

    render(<DeliveriesTab />)
    expect(await screen.findAllByRole('button', { name: /重\s*试/ })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }))
    await waitFor(() => expect(retried).toEqual({
      eventId: 'e1', ruleId: 'r1', recipient: 'u1', channel: 'wecom_default',
    }))
  })

  it('dead 未处置显示「确认已处理」：处置说明必填，提交发复合键 + 说明；已处置的行不再显示', async () => {
    let acked: unknown = null
    routeFetch({
      'GET /api/modules/notify/deliveries': () => json({
        deliveries: [
          { ...base, eventId: 'd1', status: 'dead', lastError: 'bridge 502' },
          {
            ...base, eventId: 'd2', status: 'dead', lastError: 'missing_channel:wechat_oa',
            acknowledgedAt: '2026-12-04T12:00:00Z', acknowledgedBy: 'ops', resolution: '已修 decided 规则的通道',
          },
        ],
      }),
      'GET /api/modules/notify/stats?sinceHours=24': () => json({ stats: [] }),
      'POST /api/modules/notify/deliveries/ack': (init) => {
        acked = JSON.parse(String(init!.body))
        return json({ ok: true })
      },
    })

    render(<DeliveriesTab />)
    // 只有「未处置」的 dead 有按钮；已处置的那行显示「已处理」
    const ackBtns = await screen.findAllByRole('button', { name: /确认已处理/ })
    expect(ackBtns).toHaveLength(1)
    expect(await screen.findByText('已处理')).toBeInTheDocument()

    fireEvent.click(ackBtns[0]!)
    const textarea = await screen.findByLabelText('处置说明')
    // 说明为空 ⇒ 不发请求（「怎么处理的」必填）
    const okBtns = await screen.findAllByRole('button', { name: /确\s*定/ })
    fireEvent.click(okBtns[okBtns.length - 1]!)
    expect(acked).toBeNull()

    fireEvent.change(textarea, { target: { value: '已重启桥' } })
    fireEvent.click(okBtns[okBtns.length - 1]!)
    await waitFor(() => expect(acked).toEqual({
      eventId: 'd1', ruleId: 'r1', recipient: 'u1', channel: 'wecom_default', resolution: '已重启桥',
    }))
  })
})
