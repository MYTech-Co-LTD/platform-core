// StorePicker.test.tsx — 人员页门店多选：外部客户要一眼认得出（#3313）。
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { StorePicker } from './StorePicker'

afterEach(cleanup)

describe('StorePicker', () => {
  it('★ 外部客户在选项标签后带「外部客户」，普通门店不带（#3313）', async () => {
    render(
      <StorePicker
        stores={[
          { code: 'S01', name: '一号店', kind: 'branch' },
          { code: 'XCFID-1', name: '腾冲1店', kind: 'external' },
        ]}
        value={[]}
        onChange={() => {}}
      />,
    )
    fireEvent.mouseDown(screen.getByRole('combobox'))
    expect(await screen.findByText('腾冲1店（XCFID-1）· 外部客户')).toBeInTheDocument()
    expect(screen.getByText('一号店（S01）')).toBeInTheDocument()
  })

  it('老服务端不回 kind：按普通门店展示，不白屏', async () => {
    render(<StorePicker stores={[{ code: 'S01', name: '一号店' }]} value={['S01']} onChange={() => {}} />)
    expect(screen.getByText('一号店（S01）')).toBeInTheDocument()
  })
})
