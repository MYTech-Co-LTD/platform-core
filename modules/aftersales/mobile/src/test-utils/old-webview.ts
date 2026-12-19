// test-utils/old-webview.ts —— **测试专用**：把 happy-dom 伪装成旧 WebView（没有生产消费方）。

/** v4 UUID 形状：小写十六进制、版本位 4、变体位 8/9/a/b */
export const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/**
 * 让 `typeof crypto.randomUUID === 'undefined'`，与 iOS / Safari < 15.4 的 WebKit 同形（#3319）。
 *
 * ⚠️ 不能用 `vi.spyOn(crypto, 'randomUUID').mockReturnValue(undefined)` 代替：那只是让调用
 * **返回** undefined、不抛；旧系统上是调用即抛 TypeError。做法是在实例上盖一个 undefined 的
 * 自有属性，遮住原型上的方法。用完调 {@link restoreCryptoRandomUuid}。
 */
export function withoutCryptoRandomUuid(): void {
  Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined, configurable: true, writable: true })
}

/** 撤销 {@link withoutCryptoRandomUuid}：删掉实例上的自有属性，原型上的原方法重新可见。 */
export function restoreCryptoRandomUuid(): void {
  delete (globalThis.crypto as { randomUUID?: unknown }).randomUUID
}
