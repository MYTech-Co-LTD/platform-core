export { ManifestSchema } from './manifest'
export type { ModuleManifest, ModuleManifestInferred } from './manifest'
export type {
  NotificationEventDecl, EventFieldDecl, EventRecipientDecl, EventPayloadType,
  // agent 能力网关（2026-11-16 spec §5）：face 声明面（type-only，无值导出）
  McpAudience, McpProfile, McpFaceDecl,
} from './manifest'
export { runChecks } from './checks'
export type { CheckResult } from './checks'
export { validatePayload } from './events'
export { DECLARED_GATE_APPROVED, defineModule, requireScope, declaredScopeGate, LinkError } from './module'
export type {
  ChannelAddressResolver, DeclaredEndpoint, DeptExpansion, EnqueueEventInput, EventCatalogReader,
  ExternalApprovalUpsertInput, ExternalApprovalUpsertResult,
  Identity, IdentityLinkView, IdentityLinks, LinkProvider,
  JobRunActor, JobRunView, JobsPort, SystemJobScheduleView,
  GoalReferencePort, ModuleContext, ModuleDefinition, ModulePorts, NotifyEmitInput, NotifyPort, OaEnginePort, OrganizationPort,
  OrgNodeOption,
  ResolvedPatKey, SchedulerActorLike, SchedulerPortFactory, SchedulerPortLike,
  UserStatus, UserStatusResolver,
} from './module'
export { METRIC_SOURCE_RE, TENANT_SOURCES, TENANT_STORAGE } from './module'
export type { TenantStorageConfig } from './module'
export { PLATFORM_STORAGE_ENV_KEYS, normalizeEndpoint, platformStorageFromEnv, storageRefOf } from './storage'
export { REQUESTER_CHANNEL, REQUESTER_KEY_ID } from './requester-vars'
export type { RequesterVars } from './requester-vars'
