import { describe, expect, it } from 'vitest'
import type { IdentityAccount, IdentityGrant, IdentityStore } from './identity-store'
import * as barrel from './public'

const account: IdentityAccount = {
  name: 'alice', displayName: 'Alice', roles: [], isForbidden: false, isPlatformAdmin: false, wecomUserId: null,
}
const grant: IdentityGrant = { code: 'a:b', users: ['alice'], roles: [] }

// 编译期检查：接口按 ADR §4.1.1 的形状可以被打满（少一个方法、多一个必填参数都会在这里红）
const store: IdentityStore = {
  getUser: async () => account,
  findAccountByWecom: async () => account,
  listUsers: async () => [account],
  listRoles: async () => [{ name: 'ops', displayName: '运营', users: ['alice'] }],
  getGrants: async () => [grant],
  verifyPassword: async () => ({ name: 'alice' }),
  createUser: async () => {},
  setUserForbidden: async () => {},
  deleteUser: async () => {},
  createRole: async () => {},
  deleteRole: async () => {},
  setRoleMembers: async () => {},
  grantToUser: async () => {},
  revokeFromUser: async () => {},
  grantToRole: async () => {},
  revokeFromRole: async () => {},
}

describe('IdentityStore 契约', () => {
  it('接口在运行时没有重量：桶文件里没有以值身份出现的类型', () => {
    expect(store.getUser).toBeTypeOf('function')
    expect(grant.code).toBe('a:b')
    for (const name of [
      'IdentityAccount', 'IdentityRole', 'IdentityGrant', 'IdentityStore', 'CreateAccountInput', 'AccountSource', 'CasdoorIdentityClient',
    ]) {
      expect(name in barrel).toBe(false)
    }
  })
})
