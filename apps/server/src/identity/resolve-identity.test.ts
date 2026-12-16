// resolve-identity.test.ts — 「取账号、取授权、算 scopes」唯一入口的行为（ADR §4.1.2）。不需要数据库。
import { describe, expect, it } from 'vitest'
import type { IdentityAccount, IdentityGrant, IdentityStore } from '@platform/auth-core'
import { resolveIdentity, resolveIdentityByWecom } from './resolve-identity'

const universe = ['tenant:admin', 'ticket:view', 'ticket:edit']

function account(name: string, isPlatformAdmin = false, roles: string[] = []): IdentityAccount {
  return { name, displayName: name, roles, isForbidden: false, isPlatformAdmin, wecomUserId: null }
}

/** 只实现 resolveIdentity 会调到的两个方法；别的方法被调到就直接红（说明它越界了） */
function fakeStore(accounts: IdentityAccount[], grants: IdentityGrant[]): IdentityStore {
  const unused = async (): Promise<never> => {
    throw new Error('resolveIdentity 不该调用这个方法')
  }
  return {
    getUser: async (name) => accounts.find((a) => a.name === name) ?? null,
    getGrants: async () => grants,
    findAccountByWecom: unused,
    listUsers: unused,
    listRoles: unused,
    verifyPassword: unused,
    createUser: unused,
    setUserForbidden: unused,
    deleteUser: unused,
    createRole: unused,
    deleteRole: unused,
    setRoleMembers: unused,
    grantToUser: unused,
    revokeFromUser: unused,
    grantToRole: unused,
    revokeFromRole: unused,
  }
}

describe('resolveIdentity', () => {
  it('账号不存在 → null', async () => {
    expect(await resolveIdentity(fakeStore([], []), 'ghost', universe)).toBeNull()
  })

  it('普通账号：scopes = 直挂 ∪ 角色关联；roles 与 account 原样带回', async () => {
    const alice = account('alice', false, ['ops'])
    const got = await resolveIdentity(
      fakeStore([alice], [{ code: 'ticket:view', users: [], roles: ['ops'] }, { code: 'ticket:edit', users: ['alice'], roles: [] }]),
      'alice',
      universe,
    )
    expect(got).toEqual({ account: alice, roles: ['ops'], scopes: ['ticket:edit', 'ticket:view'] })
  })

  it('平台超管：scopes 是全集（排序去重后的结果）', async () => {
    const root = account('root', true)
    expect((await resolveIdentity(fakeStore([root], []), 'root', universe))?.scopes)
      .toEqual(['tenant:admin', 'ticket:edit', 'ticket:view'])
  })

  it('禁用态不在这里拦：原样带回，由调用方按各自的口径处理', async () => {
    const banned: IdentityAccount = { ...account('banned'), isForbidden: true }
    expect((await resolveIdentity(fakeStore([banned], []), 'banned', universe))?.account.isForbidden).toBe(true)
  })

  it('存储故障原样抛：调用方按既有口径降级或回 503', async () => {
    const boom = new Error('db down')
    const store = fakeStore([], [])
    store.getUser = async () => {
      throw boom
    }
    await expect(resolveIdentity(store, 'alice', universe)).rejects.toBe(boom)
  })
})

describe('resolveIdentityByWecom（企微回调与渠道 C 用：经 findAccountByWecom 找账号）', () => {
  /** 只实现 findAccountByWecom 与 getGrants；getUser 被调到就红——这条入口不该按账号名查 */
  function wecomStore(byWecom: Record<string, IdentityAccount>, grants: IdentityGrant[]): IdentityStore {
    const store = fakeStore([], grants)
    store.findAccountByWecom = async (userid) => byWecom[userid] ?? null
    store.getUser = async () => {
      throw new Error('resolveIdentityByWecom 不该走 getUser')
    }
    return store
  }

  it('按企微 ID 找到账号；权限按账号名算（平台库里企微 ID 与账号名可以不是同一个串）', async () => {
    const alice = account('alice', false, ['ops'])
    const got = await resolveIdentityByWecom(
      wecomStore({ 'wx-alice': alice }, [{ code: 'ticket:edit', users: ['alice'], roles: [] }]),
      'wx-alice',
      universe,
    )
    expect(got).toEqual({ account: alice, roles: ['ops'], scopes: ['ticket:edit'] })
  })

  it('找不到 → null；存储故障原样抛', async () => {
    expect(await resolveIdentityByWecom(wecomStore({}, []), 'nobody', universe)).toBeNull()
    const boom = new Error('db down')
    const store = wecomStore({}, [])
    store.findAccountByWecom = async () => {
      throw boom
    }
    await expect(resolveIdentityByWecom(store, 'wx-alice', universe)).rejects.toBe(boom)
  })
})
