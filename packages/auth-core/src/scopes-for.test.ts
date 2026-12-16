import { describe, expect, it } from 'vitest'
import { effectiveScopes } from './effective-scopes'
import { scopesFor } from './scopes-for'

const grants = [
  { code: 'ticket:view', users: ['alice'], roles: [] },
  { code: 'ticket:edit', users: [], roles: ['ops'] },
  { code: 'ticket:admin', users: ['bob'], roles: ['finance'] },
]
const universe = ['tenant:admin', 'ticket:view', 'ticket:edit', 'ticket:admin', 'forms:global-manage']

describe('scopesFor', () => {
  it('普通账号：直挂 ∪ 角色关联，与 effectiveScopes 逐值一致', () => {
    const got = scopesFor({ name: 'alice', isPlatformAdmin: false }, ['ops'], grants, universe)
    expect(got).toEqual(['ticket:edit', 'ticket:view'])
    expect(got).toEqual(effectiveScopes(
      'alice',
      ['ops'],
      grants.map((g) => ({ users: g.users, roles: g.roles, resources: [g.code] })),
    ))
  })

  it('普通账号拿不到没人授的码，哪怕码在全集里', () => {
    expect(scopesFor({ name: 'nobody', isPlatformAdmin: false }, [], grants, universe)).toEqual([])
  })

  it('平台超管：恰好是全集（含平台专属码），排序去重；不看它自己的授权行', () => {
    expect(scopesFor({ name: 'root', isPlatformAdmin: true }, ['ops'], grants, universe))
      .toEqual(['forms:global-manage', 'tenant:admin', 'ticket:admin', 'ticket:edit', 'ticket:view'])
  })

  it('平台超管：全集里的空串被过滤', () => {
    expect(scopesFor({ name: 'root', isPlatformAdmin: true }, [], [], ['b:2', '', 'a:1']))
      .toEqual(['a:1', 'b:2'])
  })

  it('授权行里不在全集中的码（已下线模块遗留）对普通账号照常算进来——与迁移前一致，门卫不认它，所以无害', () => {
    expect(scopesFor(
      { name: 'alice', isPlatformAdmin: false },
      [],
      [{ code: 'gone:code', users: ['alice'], roles: [] }],
      universe,
    )).toEqual(['gone:code'])
  })
})
