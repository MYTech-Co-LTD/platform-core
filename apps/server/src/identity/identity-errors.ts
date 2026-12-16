// identity-errors.ts — 身份存储的可判别错误（ADR 2026-12-16-platform-identity-self-hosted-design §4.1）。
// 调用点（登录路、管理路由、命令）按 code 分支；message 只给人看，不承载契约。
export type IdentityStoreErrorCode =
  // org 在 platform.tenant 里不存在
  | 'UNKNOWN_ORG'
  | 'ACCOUNT_NOT_FOUND'
  | 'ACCOUNT_EXISTS'
  // tenantsub：旧订阅锚用户名，保留禁用
  | 'RESERVED_NAME'
  // 同一租户内企微 ID 已被别的账号占用
  | 'WECOM_ID_CONFLICT'
  | 'INVALID_INPUT'
  | 'ROLE_NOT_FOUND'
  | 'ROLE_EXISTS'
  // 角色还有成员或授权：先摘干净再删（ADR §6 第 5 条）
  | 'ROLE_NOT_EMPTY'
  // 对非平台超管账号做了只有超管才能做的操作（设密码、降级）
  | 'NOT_PLATFORM_ADMIN'

export class IdentityStoreError extends Error {
  readonly code: IdentityStoreErrorCode

  constructor(code: IdentityStoreErrorCode, message: string) {
    super(message)
    this.name = 'IdentityStoreError'
    this.code = code
  }
}
