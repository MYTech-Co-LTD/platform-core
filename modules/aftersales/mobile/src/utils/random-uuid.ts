// utils/random-uuid.ts —— 移动端生成 UUID 的**唯一入口**（#3319）。
//
// 为什么不直接调 `crypto.randomUUID()`：它是 Safari / iOS **15.4** 才有的，而微信用的是系统 WebKit。
// 2026-12-19 生产：一名员工（iPhone，iOS 15.2.1）在提报页选图即报「文件 X 上传失败」——
// `addAttachment` 第一行就在这个 API 上抛 TypeError，预签名请求根本没发出去，服务端零痕迹；
// 提交工单用的幂等键也走它 ⇒ 那台手机连提交都做不了。让客户升级系统不现实（人裁），由我们兼容。
//
// 兜底用 `crypto.getRandomValues`：Safari 11.1 起就有，而且**不要求安全上下文**
// （`randomUUID` 要求），按 WebCrypto 规范输出均匀分布的密码学随机数——拼出来的 v4 与原生
// 的区别只是「不是一次调用生成的」，碰撞概率同阶，做幂等键足够。
//
// ⚠️ 移动端**不要再裸调 `crypto.randomUUID`**（它也不会被 typecheck / 单测拦住），一律用这里。

/**
 * 生成一个 v4 UUID（小写、带连字符，与 `crypto.randomUUID()` 的输出同形）。
 * 原生可用就用原生；没有则用 `getRandomValues` 拼；两者都没有就明说原因并抛——
 * 幂等键不能静默降级成可猜的值。
 */
export function randomUuid(): string {
  const c: Crypto | undefined = globalThis.crypto
  if (typeof c?.randomUUID === 'function') return c.randomUUID()
  if (typeof c?.getRandomValues !== 'function') {
    throw new Error('UUID_UNAVAILABLE: 当前环境没有 crypto.getRandomValues，无法生成请求标识')
  }

  const bytes = new Uint8Array(16)
  c.getRandomValues(bytes)
  // RFC 4122 §4.4：第 6 字节高 4 位固定为版本号 4，第 8 字节高 2 位固定为变体 10
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
