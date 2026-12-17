// notify-inbox-role-sync.test.ts — 纯核：角色成员对齐（不连 Casdoor）
import { describe, expect, it } from 'vitest'
import { desiredRoleMembers, sameMembers } from './notify-inbox-role-sync.mjs'

describe('desiredRoleMembers', () => {
  it('去 org 前缀、去禁用、去重并排序', () => {
    const users = [
      { name: 'o/alice' },
      { name: 'bob' },
      { name: 'o/bob' },
      { name: 'o/carol', isForbidden: true },
      { name: 'o/alice' },
    ]
    expect(desiredRoleMembers(users, 'o')).toEqual(['alice', 'bob'])
  })

  it('空列表 ⇒ 空成员（不会把全员误挂）', () => {
    expect(desiredRoleMembers([], 'o')).toEqual([])
  })
})

describe('sameMembers', () => {
  it('短名/全形混写视为同一人，顺序无关', () => {
    expect(sameMembers(['o/alice', 'bob'], ['bob', 'alice'])).toBe(true)
    expect(sameMembers(['alice'], ['alice', 'bob'])).toBe(false)
    expect(sameMembers(['alice'], ['carol'])).toBe(false)
  })
})

// ── IdentityStore 版收敛核心（身份自持 P3b）──
import { syncInboxRole } from './notify-inbox-role-sync.mjs'

function fakeStore(opts: {
  users?: Array<{ name: string; isForbidden?: boolean }>
  roles?: Array<{ name: string; displayName: string; users: string[] }>
  grants?: Array<{ code: string; users: string[]; roles: string[] }>
}) {
  const calls: string[] = []
  let roles = (opts.roles ?? []).map((r) => ({ ...r, users: [...r.users] }))
  let grants = (opts.grants ?? []).map((g) => ({ ...g, users: [...g.users], roles: [...g.roles] }))
  const store = {
    getGrants: async () => grants,
    createRole: async (input: { name: string; displayName?: string }) => {
      calls.push(`createRole:${input.name}`)
      // 真 PgIdentityStore 行为：已存在角色抛 ROLE_EXISTS（测试替身收严到真机形状）
      if (roles.some((r) => r.name === input.name)) throw new Error('ROLE_EXISTS')
      roles = [...roles, { name: input.name, displayName: input.displayName ?? input.name, users: [] }]
    },
    listUsers: async () => (opts.users ?? []).map((u) => ({
      name: u.name, displayName: u.name, roles: [], isForbidden: u.isForbidden === true,
      isPlatformAdmin: false, wecomUserId: null,
    })),
    listRoles: async () => roles,
    setRoleMembers: async (name: string, users: string[]) => {
      calls.push(`setRoleMembers:${name}:${users.join(',')}`)
      roles = roles.map((r) => (r.name === name ? { ...r, users: [...users] } : r))
    },
    grantToRole: async (code: string, role: string) => {
      calls.push(`grantToRole:${code}:${role}`)
      if (!grants.some((g) => g.code === code && g.roles.includes(role))) {
        grants = [...grants, { code, users: [], roles: [role] }]
      }
    },
  }
  return { store, calls }
}

describe('syncInboxRole（IdentityStore）', () => {
  it('platform 源：没有码目录也照常收敛；第二次成员已齐 ⇒ changed=false 不重设成员', async () => {
    const { store, calls } = fakeStore({
      users: [{ name: 'alice' }, { name: 'bob' }, { name: 'carol', isForbidden: true }],
      grants: [],
    })
    const first = await syncInboxRole(store, 'acme', 'platform')
    expect(first).toEqual({ org: 'acme', members: 2, changed: true })
    expect(calls).toContain('setRoleMembers:notify-inbox-readers:alice,bob')
    expect(calls).toContain('grantToRole:notify:inbox:notify-inbox-readers')
    calls.length = 0
    const second = await syncInboxRole(store, 'acme', 'platform')
    expect(second).toEqual({ org: 'acme', members: 2, changed: false })
    expect(calls.some((c) => c.startsWith('setRoleMembers:'))).toBe(false)
    expect(calls.some((c) => c.startsWith('createRole:'))).toBe(false) // 已存在角色不再 createRole
  })

  it('casdoor 源：权限码记录不存在 ⇒ 报错（保持原有防静默空壳）', async () => {
    const { store } = fakeStore({ users: [{ name: 'alice' }], grants: [] })
    await expect(syncInboxRole(store, 'acme', 'casdoor')).rejects.toThrow(/权限码/)
  })

  it('casdoor 源：码记录存在 ⇒ 正常收敛', async () => {
    const { store } = fakeStore({
      users: [{ name: 'acme/alice' }],
      grants: [{ code: 'notify:inbox', users: [], roles: [] }],
    })
    const out = await syncInboxRole(store, 'acme', 'casdoor')
    expect(out).toEqual({ org: 'acme', members: 1, changed: true })
  })
})
