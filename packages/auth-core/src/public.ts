export { normalizeScopes } from './normalize-scopes'
export { effectiveScopes } from './effective-scopes'
export { collectHolders, shortName } from './permission-holders'
export type { HolderPermission, HolderRole, Holders } from './permission-holders'
export { CasdoorClient } from './casdoor-client'
export type { CasdoorClientOptions, CasdoorUser, CasdoorPermission, CasdoorSubscription, CasdoorGroup, CasdoorRole, CasdoorListedUser } from './casdoor-client'
export { buildGroupTree } from './group-tree'
export type { CasdoorGroupLike, GroupTreeNode } from './group-tree'
export {
  SESSION_COOKIE,
  SESSION_TTL_SEC,
  SCOPES_TTL_SEC,
  signSession,
  verifySession,
  needsRenew,
  needsScopeRefresh,
  csrfToken,
} from './session'
export type { SessionPayload } from './session'
export { buildAuthorizeUrl, buildWecomQrUrl, buildWecomSilentUrl, wecomUserIdForCode } from './wecom'
export type { WecomCorpConfig } from './wecom'
export { buildWechatOaSilentUrl, wechatOaOpenidForCode } from './wechat-oa'
// MockCasdoor 故意不进 public 导出：它只属于 src/test-util/，测试与冒烟脚本从包内路径引入
export { hashPassword, verifyPasswordHash, generatePassword } from './password'
export { scopesFor } from './scopes-for'
export type {
  AccountSource,
  CreateAccountInput,
  IdentityAccount,
  IdentityGrant,
  IdentityRole,
  IdentityStore,
} from './identity-store'
export { CasdoorIdentityStore } from './casdoor-identity-store'
export type { CasdoorIdentityClient } from './casdoor-identity-store'
