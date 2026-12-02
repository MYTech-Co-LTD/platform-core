// AttachmentStrip.tsx — 处理弹窗里的附件缩略图（2026-12-02）。
//
// 与 AttachmentPreview 的关系：这里只渲染**缩略/占位**，点击仍走 onOpen → 现有预览弹窗看原图/原视频。
// 图片字节复用 attachment-cache（处理弹窗打开时已并发预缓存，命中即秒开；不额外下载）；
// 视频只用预签名 URL + preload="metadata"，不整段拉取；Excel 显示表格图标 + 文件名。
import { useEffect, useState } from 'react'
import { Typography } from 'antd'
import type { TicketAttachment } from '../../api-types'
import { imageObjectUrl, videoUrl } from './lib/attachment-cache'
import { isExcelType } from './lib/attachment-kind'

const BOX = 72

function Thumb(props: { item: TicketAttachment; label: string; onOpen: () => void }) {
  const { item, label, onOpen } = props
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const kind = item.contentType.startsWith('video/')
    ? 'video'
    : item.contentType.startsWith('image/') ? 'image' : 'file'

  useEffect(() => {
    if (kind === 'file') return
    let alive = true
    setSrc(null)
    setFailed(false)
    const task = kind === 'video' ? videoUrl(item) : imageObjectUrl(item)
    task
      .then((u) => { if (alive) setSrc(u) })
      .catch(() => { if (alive) setFailed(true) })
    return () => { alive = false }
  }, [item.id, item.contentType, kind])

  return (
    <button
      type="button"
      onClick={onOpen}
      title={label}
      style={{
        width: BOX, height: BOX, padding: 0, border: '1px solid #e5e7eb', borderRadius: 8,
        overflow: 'hidden', background: '#f5f5f5', cursor: 'pointer', position: 'relative',
      }}
    >
      {kind === 'file' ? (
        <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: 2 }}>
          <i className={`fa ${isExcelType(item.contentType) ? 'fa-file-excel-o' : 'fa-file-o'}`} style={{ fontSize: 22, color: isExcelType(item.contentType) ? '#1D6F42' : '#8c8c8c' }} />
          <span style={{ fontSize: 10, color: '#8c8c8c' }}>{isExcelType(item.contentType) ? '表格' : '附件'}</span>
        </span>
      ) : src ? (
        kind === 'video' ? (
          <>
            <video src={src} muted playsInline preload="metadata" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
            <span style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(0,0,0,.28)' }}>
              <i className="fa fa-play" style={{ color: '#fff', fontSize: 16 }} />
            </span>
          </>
        ) : (
          <img src={src} alt={label} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
        )
      ) : (
        <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', fontSize: 12, color: failed ? '#E5484D' : '#8c8c8c' }}>
          {failed ? '加载失败' : '加载中'}
        </span>
      )}
    </button>
  )
}

export function AttachmentStrip(props: {
  items: TicketAttachment[]
  onOpen: (index: number) => void
}) {
  if (props.items.length === 0) return <Typography.Text type="secondary">无附件</Typography.Text>
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      {props.items.map((a, i) => (
        <Thumb
          key={a.id}
          item={a}
          label={`${a.contentType.startsWith('video/') ? '视频' : a.contentType.startsWith('image/') ? '图片' : isExcelType(a.contentType) ? '表格' : '附件'} ${i + 1}`}
          onOpen={() => props.onOpen(i)}
        />
      ))}
    </div>
  )
}
