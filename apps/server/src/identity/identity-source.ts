// identity-source.ts — 身份源开关 PLATFORM_IDENTITY_SOURCE 的解析（ADR 2026-12-16-platform-identity-self-hosted-design §8.1）。
//
// 取值 casdoor | platform。**未设或非法一律按 casdoor**：漏配时走老路，不会悄悄切到新库。
// 与 subscription-source.ts 的 resolveSubscriptionSource 同一句口径（fail-closed）——
// 那边的理由在这里同样成立：默认值必须站在「今天还在跑」的那一侧。
//
// 开关怎么读、怎么打印、怎么交给工厂，是宿主装配（app.ts）的事；本文件只回答「这个原始值算哪个源」。
export type IdentitySource = 'casdoor' | 'platform'

export function resolveIdentitySource(raw: string | undefined): IdentitySource {
  return raw === 'platform' ? 'platform' : 'casdoor'
}
