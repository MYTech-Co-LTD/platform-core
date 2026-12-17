// casdoor-identity-store.test.ts — CasdoorIdentityStore 的行为（ADR 2026-12-16-platform-identity-self-hosted-design §4.1.1、§8.1）。
//
// 两层证据，缺一不可：
//  · 委托关系（桩客户端）：适配器的每个方法落到 CasdoorClient 的哪个方法、参数是否原样透传；
//  · 映射与语义（MockCasdoor 真机形状替身 + 真 CasdoorClient）：账号 / 角色 / 授权怎么从 Casdoor 的形状
//    投影成 IdentityStore 的形状，以及「只有真不存在才返回 null、故障抛错」的契约。
// 不需要数据库。
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CasdoorClient, effectiveScopes, scopesFor } from './public'
import { MockCasdoor } from './test-util/mock-casdoor'
import { CasdoorIdentityStore } from './casdoor-identity-store'

const ORG = 'acme'

/**
 * 桩客户端：只记录调用、返回预设值——测「委托给谁、参数是否原样」。
 * 字段名用 CasdoorClient 的方法名，这样「适配器方法 → 客户端方法」的对应关系在断言里一目了然。
 */
function stubClient() {
  return {
    verifyPassword: vi.fn(async (_username: string, _password: string) => ({ name: 'alice' })),
    getUser: vi.fn(async (_name: string) => ({
      name: 'alice', roles: ['ops'], displayName: '爱丽丝', isAdmin: false, isForbidden: false,
    })),
    getPermissions: vi.fn(async () => [
      { users: ['alice'], roles: ['ops'], resources: ['ticket:view', 'ticket:edit'] },
      { users: ['carol'], roles: [], resources: [] },
    ]),
    listUsers: vi.fn(async () => [
      { name: 'alice', displayName: '爱丽丝', isForbidden: false, groups: ['acme/dev'], roles: [] },
      { name: 'bob', displayName: 'bob', isForbidden: true, groups: [], roles: [] },
    ]),
    listRoles: vi.fn(async () => [{ name: 'ops', displayName: '运营', users: ['acme/alice', 'bob'] }]),
    ensureUser: vi.fn(async (_name: string) => {}),
    ensureWecomUser: vi.fn(async (_name: string, _opts: { wecom: string; displayName?: string | null; forbidden?: boolean }) => {}),
    setRoleMembers: vi.fn(async (_name: string, _users: ReadonlyArray<string>) => {}),
    grantPermissionToRole: vi.fn(async (_code: string, _role: string) => {}),
    revokePermissionFromRole: vi.fn(async (_code: string, _role: string) => {}),
    createRole: vi.fn(async (_input: { name: string; displayName?: string }) => {}),
    deleteRole: vi.fn(async (_name: string) => {}),
    setUserForbidden: vi.fn(async (_name: string, _forbidden: boolean) => {}),
    deleteUser: vi.fn(async (_name: string) => {}),
    grantPermissionToUser: vi.fn(async (_code: string, _user: string) => {}),
    revokePermissionFromUser: vi.fn(async (_code: string, _user: string) => {}),
  }
}

function clientFor(mock: MockCasdoor, org: string = ORG): CasdoorClient {
  return new CasdoorClient({
    origin: mock.origin, clientId: 'test-client', clientSecret: '', org,
    adminUser: 'admin', adminPwd: 'pw',
  })
}

/**
 * 真机形状的种子（与 pat-auth.test.ts 同款约定）。三个账号各代表一种形态：
 * alice 有角色与显示名；bob 被禁用；carol 的角色是 `org/角色` 全形（历史数据两种形态并存）。
 * 权限三条：一条记录带两个码、一条只挂角色、一条没有码（不该产出任何授权行）。
 */
function seed(): MockCasdoor {
  return new MockCasdoor({
    users: [
      { name: 'alice', password: 'pw', owner: ORG, roles: ['ops'], displayName: '爱丽丝' },
      { name: 'bob', password: 'pw', owner: ORG, isForbidden: true },
      { name: 'carol', password: 'pw', owner: ORG, roles: [`${ORG}/finance`] },
    ],
    perms: [
      { owner: ORG, name: 'p-view', users: ['alice'], roles: ['ops'], resources: ['ticket:view', 'ticket:edit'] },
      { owner: ORG, name: 'p-admin', users: [], roles: [`${ORG}/finance`], resources: ['ticket:admin'] },
      { owner: ORG, name: 'p-empty', users: ['carol'], resources: [] },
    ],
    roles: [
      { owner: ORG, name: 'ops', displayName: '运营', users: [`${ORG}/alice`, 'bob'] },
      { owner: ORG, name: 'finance', displayName: '财务', users: [] },
    ],
  })
}

describe('CasdoorIdentityStore：读（委托关系）', () => {
  it('getUser 落到客户端 getUser；名字原样透传', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    expect(await store.getUser('alice')).toEqual({
      name: 'alice', displayName: '爱丽丝', roles: ['ops'], isForbidden: false, isPlatformAdmin: false, wecomUserId: null,
    })
    expect(client.getUser).toHaveBeenCalledTimes(1)
    expect(client.getUser).toHaveBeenCalledWith('alice')
  })

  it('isAdmin 不是平台超管：Casdoor 那边没有这个概念，适配器里恒为 false（未切换时惰性的结构保证）', async () => {
    const client = stubClient()
    client.getUser.mockResolvedValue({ name: 'root', roles: [], displayName: 'root', isAdmin: true, isForbidden: false })
    expect((await new CasdoorIdentityStore(client).getUser('root'))?.isPlatformAdmin).toBe(false)
  })

  it('findAccountByWecom 就是按账号名查：Casdoor 适配器里没有企微 ID 这一维', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    expect(await store.findAccountByWecom('wx-alice')).toEqual(await store.getUser('wx-alice'))
    expect(client.getUser).toHaveBeenCalledTimes(2)
    expect(client.getUser).toHaveBeenNthCalledWith(1, 'wx-alice')
    expect(client.getUser).toHaveBeenNthCalledWith(2, 'wx-alice')
  })

  it('listUsers 去掉 groups、补两个恒定字段；listRoles 原样透传', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    expect(await store.listUsers()).toEqual([
      { name: 'alice', displayName: '爱丽丝', roles: [], isForbidden: false, isPlatformAdmin: false, wecomUserId: null },
      { name: 'bob', displayName: 'bob', roles: [], isForbidden: true, isPlatformAdmin: false, wecomUserId: null },
    ])
    expect(await store.listRoles()).toEqual([{ name: 'ops', displayName: '运营', users: ['acme/alice', 'bob'] }])
  })

  it('getGrants：一条权限记录里有几个码就展开成几行，users / roles 原样带走；没有码的记录不产行', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    expect(await store.getGrants()).toEqual([
      { code: 'ticket:view', users: ['alice'], roles: ['ops'] },
      { code: 'ticket:edit', users: ['alice'], roles: ['ops'] },
    ])
  })

  it('verifyPassword 落到客户端 verifyPassword，返回值原样透传', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    expect(await store.verifyPassword('alice', 'pw')).toEqual({ name: 'alice' })
    expect(client.verifyPassword).toHaveBeenCalledTimes(1)
    expect(client.verifyPassword).toHaveBeenCalledWith('alice', 'pw')
  })
})

describe('CasdoorIdentityStore：读（真机形状替身）', () => {
  let mock: MockCasdoor
  let client: CasdoorClient
  let store: CasdoorIdentityStore

  beforeAll(async () => {
    mock = seed()
    await mock.start()
    client = clientFor(mock)
    store = new CasdoorIdentityStore(client)
  })
  afterAll(async () => {
    await mock.stop()
  })

  it('getUser：有显示名的照搬；没显示名的用账号名；被禁用的带标记；不存在的返回 null', async () => {
    expect(await store.getUser('alice')).toEqual({
      name: 'alice', displayName: '爱丽丝', roles: ['ops'], isForbidden: false, isPlatformAdmin: false, wecomUserId: null,
    })
    expect(await store.getUser('bob')).toMatchObject({ name: 'bob', displayName: 'bob', isForbidden: true })
    expect(await store.getUser('nobody')).toBeNull()
  })

  it('getUser：上游报错时抛，不折成 null（折成 null 会让调用方误判「账号没了」而清会话）', async () => {
    mock.setGetUserFault('error')
    try {
      await expect(store.getUser('alice')).rejects.toThrow(/casdoor get-user/)
    } finally {
      mock.setGetUserFault('off')
    }
    expect(await store.getUser('alice')).not.toBeNull()
  })

  it('listUsers / listRoles：条数、顺序与原始客户端一致', async () => {
    const [rawUsers, users, rawRoles, roles] = await Promise.all([
      client.listUsers(), store.listUsers(), client.listRoles(), store.listRoles(),
    ])
    expect(users.map((u) => u.name)).toEqual(rawUsers.map((u) => u.name))
    expect(roles).toEqual(rawRoles)
  })

  it('getGrants：按码展开，顺序随权限记录；只挂角色的那条带着全形角色名', async () => {
    expect(await store.getGrants()).toEqual([
      { code: 'ticket:view', users: ['alice'], roles: ['ops'] },
      { code: 'ticket:edit', users: ['alice'], roles: ['ops'] },
      { code: 'ticket:admin', users: [], roles: [`${ORG}/finance`] },
    ])
  })

  it('verifyPassword：口令对 → { name }；口令错 → null', async () => {
    expect(await store.verifyPassword('alice', 'pw')).toEqual({ name: 'alice' })
    expect(await store.verifyPassword('alice', 'wrong')).toBeNull()
  })
})

describe('CasdoorIdentityStore：写（委托关系）', () => {
  it('createUser 不带企微 ID → ensureUser(name)：JIT 自动建号的最小账号', async () => {
    const client = stubClient()
    await new CasdoorIdentityStore(client).createUser({ name: 'dave', via: 'wecom-jit' })
    expect(client.ensureUser).toHaveBeenCalledTimes(1)
    expect(client.ensureUser).toHaveBeenCalledWith('dave')
    expect(client.ensureWecomUser).not.toHaveBeenCalled()
  })

  it('createUser 带企微 ID → ensureWecomUser(name, { wecom, displayName, forbidden })：通讯录同步建号', async () => {
    const client = stubClient()
    await new CasdoorIdentityStore(client)
      .createUser({ name: 'erin', displayName: '王五', wecomUserId: 'wx-erin', isForbidden: true, via: 'wecom-sync' })
    expect(client.ensureWecomUser).toHaveBeenCalledTimes(1)
    expect(client.ensureWecomUser).toHaveBeenCalledWith('erin', { wecom: 'wx-erin', displayName: '王五', forbidden: true })
    expect(client.ensureUser).not.toHaveBeenCalled()
  })

  it('createUser 带企微 ID 但 via = wecom-jit → 仍是 ensureUser：企微 ID 是给平台源用的，不进 Casdoor', async () => {
    // ADR §4.5：自动建出的号「账号名与企微 ID 都是 userid」——那是平台库的语义。
    // Casdoor 这边的 JIT 建号载荷必须与带企微 ID 之前逐字节相同，否则未切换时的行为就变了。
    const client = stubClient()
    await new CasdoorIdentityStore(client)
      .createUser({ name: 'wo_new', wecomUserId: 'wo_new', via: 'wecom-jit' })
    expect(client.ensureUser).toHaveBeenCalledTimes(1)
    expect(client.ensureUser).toHaveBeenCalledWith('wo_new')
    expect(client.ensureWecomUser).not.toHaveBeenCalled()
  })

  it('十个写方法逐个落到对应的客户端方法，参数原样透传', async () => {
    const client = stubClient()
    const store = new CasdoorIdentityStore(client)
    await store.setUserForbidden('bob', true)
    await store.deleteUser('carol')
    await store.createRole({ name: 'auditors', displayName: '审计' })
    await store.deleteRole('auditors')
    await store.setRoleMembers('ops', ['alice', 'bob'])
    await store.grantToUser('ticket:view', 'dave')
    await store.revokeFromUser('ticket:view', 'dave')
    await store.grantToRole('ticket:edit', 'finance')
    await store.revokeFromRole('ticket:edit', 'finance')

    expect(client.setUserForbidden).toHaveBeenCalledWith('bob', true)
    expect(client.deleteUser).toHaveBeenCalledWith('carol')
    expect(client.createRole).toHaveBeenCalledWith({ name: 'auditors', displayName: '审计' })
    expect(client.deleteRole).toHaveBeenCalledWith('auditors')
    expect(client.setRoleMembers).toHaveBeenCalledWith('ops', ['alice', 'bob'])
    expect(client.grantPermissionToUser).toHaveBeenCalledWith('ticket:view', 'dave')
    expect(client.revokePermissionFromUser).toHaveBeenCalledWith('ticket:view', 'dave')
    expect(client.grantPermissionToRole).toHaveBeenCalledWith('ticket:edit', 'finance')
    expect(client.revokePermissionFromRole).toHaveBeenCalledWith('ticket:edit', 'finance')
  })
})

describe('CasdoorIdentityStore：写（真机形状替身）', () => {
  let mock: MockCasdoor
  let store: CasdoorIdentityStore

  beforeAll(async () => {
    mock = seed()
    await mock.start()
    store = new CasdoorIdentityStore(clientFor(mock))
  })
  afterAll(async () => {
    await mock.stop()
  })

  it('createUser 不带企微 ID：建出的号显示名就是账号名', async () => {
    await store.createUser({ name: 'dave', via: 'wecom-jit' })
    expect(await store.getUser('dave')).toMatchObject({ name: 'dave', displayName: 'dave', isForbidden: false })
    expect(mock.addUserCalls.at(-1)).toMatchObject({ owner: ORG, name: 'dave', displayName: 'dave' })
  })

  it('createUser 带企微 ID：企微字段与禁用态写进去，写后回读通过', async () => {
    await store.createUser({ name: 'erin', displayName: '王五', wecomUserId: 'wx-erin', isForbidden: true, via: 'wecom-sync' })
    expect(mock.userIn(ORG, 'erin')).toMatchObject({ displayName: '王五', wecom: 'wx-erin', isForbidden: true })
    expect(await store.getUser('erin')).toMatchObject({ isForbidden: true })
  })

  it('setUserForbidden / deleteUser：效果读得回来', async () => {
    await store.setUserForbidden('bob', false)
    expect((await store.getUser('bob'))?.isForbidden).toBe(false)
    await store.setUserForbidden('alice', true)
    expect((await store.getUser('alice'))?.isForbidden).toBe(true)
    await store.deleteUser('carol')
    expect(await store.getUser('carol')).toBeNull()
    expect(mock.deleteUserCalls).toContainEqual({ owner: ORG, name: 'carol' })
  })

  it('角色：建、改成员、删', async () => {
    await store.createRole({ name: 'auditors', displayName: '审计' })
    expect(await store.listRoles()).toContainEqual({ name: 'auditors', displayName: '审计', users: [] })
    await store.setRoleMembers('finance', ['alice'])
    expect((await store.listRoles()).find((r) => r.name === 'finance')?.users).toEqual([`${ORG}/alice`])
    await store.deleteRole('auditors')
    expect((await store.listRoles()).some((r) => r.name === 'auditors')).toBe(false)
  })

  it('授权：对账号、对角色各授一次再收回，读回来与期望一致', async () => {
    await store.grantToUser('ticket:admin', 'alice')
    expect((await store.getGrants()).find((g) => g.code === 'ticket:admin')?.users).toEqual([`${ORG}/alice`])
    await store.revokeFromUser('ticket:admin', 'alice')
    expect((await store.getGrants()).find((g) => g.code === 'ticket:admin')?.users).toEqual([])

    await store.grantToRole('ticket:view', 'finance')
    expect((await store.getGrants()).find((g) => g.code === 'ticket:view')?.roles).toEqual(['ops', `${ORG}/finance`])
    await store.revokeFromRole('ticket:view', 'finance')
    expect((await store.getGrants()).find((g) => g.code === 'ticket:view')?.roles).toEqual(['ops'])
  })
})

describe('惰性的结构保证：同一份 Casdoor 数据，经适配器算出的权限与旧算法逐值一致', () => {
  const universe = ['tenant:admin', 'ticket:view', 'ticket:edit', 'ticket:admin']

  it('每个账号：scopesFor(适配器的账号与授权) ≡ effectiveScopes(原始客户端的用户与权限)', async () => {
    const mock = seed()
    await mock.start()
    try {
      const client = clientFor(mock)
      const store = new CasdoorIdentityStore(client)
      const grants = await store.getGrants()
      const names = (await client.listUsers()).map((u) => u.name)
      expect(names).toEqual(['alice', 'bob', 'carol']) // 自证：样本确实是三个，不是空转
      const legacyPerms = await client.getPermissions()
      for (const name of names) {
        const [rawUser, account] = await Promise.all([client.getUser(name), store.getUser(name)])
        if (rawUser === null || account === null) {
          // 两边对「存不存在」的判断必须一致：要么都查到，要么都没查到
          expect(rawUser).toBe(account)
          continue
        }
        const legacy = effectiveScopes(name, rawUser.roles ?? [], legacyPerms)
        expect(scopesFor(account, account.roles, grants, universe)).toEqual(legacy)
      }
    } finally {
      await mock.stop()
    }
  })

  it('具体值也钉一遍（免得上面的等式两边一起错）：直挂、角色全形、没有授权三种形态', async () => {
    const mock = seed()
    await mock.start()
    try {
      const store = new CasdoorIdentityStore(clientFor(mock))
      const grants = await store.getGrants()
      const scopesOf = async (name: string): Promise<string[]> => {
        const account = await store.getUser(name)
        if (account === null) throw new Error(`样本账号 ${name} 查不到`)
        return scopesFor(account, account.roles, grants, universe)
      }
      expect(await scopesOf('alice')).toEqual(['ticket:edit', 'ticket:view']) // 直挂 + 角色 ops
      expect(await scopesOf('carol')).toEqual(['ticket:admin']) // 角色是 acme/finance 全形
      expect(await scopesOf('bob')).toEqual([]) // 谁也没授
    } finally {
      await mock.stop()
    }
  })
})
