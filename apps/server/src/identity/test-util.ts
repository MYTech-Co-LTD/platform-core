// test-util.ts — 测试装配用：把「按 org 给 CasdoorClient」的工厂包成 IdentityStore 工厂。
//
// 只给 *.test.ts 用（与 auth-core 的 src/test-util/ 同一位置约定）。生产装配不走这里——
// app.ts 用 createIdentityStoreFactory 按身份源装配。
//
// 测试仍用 MockCasdoor（或对象桩）播种 Casdoor 形状的数据，再经这里包一层适配器：
// 于是「调用点只认 IdentityStore」之后，既有用例的主体一行不用改。
import { CasdoorIdentityStore, type CasdoorClient } from '@platform/auth-core'
import type { IdentityStoreFactory } from './identity-store-factory'

export function identityOf(casdoorFor: (org: string) => CasdoorClient): IdentityStoreFactory {
  return (org) => new CasdoorIdentityStore(casdoorFor(org))
}
