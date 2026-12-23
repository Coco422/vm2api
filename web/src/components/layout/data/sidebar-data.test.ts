import { describe, expect, it } from 'vitest'
import { homePathFor, navGroupsFor, visibleNavGroups } from './sidebar-data'

describe('sidebar permissions', () => {
  it('lets tenants choose global and personal statistics under the statistics capability', () => {
    const groups = visibleNavGroups({
      views: ['vm', 'keys', 'logs', 'statistics'],
      role: 'user',
    })
    expect(groups[0].items.map(({ title, url }) => ({ title, url }))).toEqual([
      { title: '全局统计', url: '/global-statistics' },
      { title: '个人统计', url: '/statistics' },
      { title: '日志', url: '/logs' },
    ])
    expect(
      visibleNavGroups({ views: ['vm'], role: 'user' }).flatMap((g) =>
        g.items.map((i) => i.url)
      )
    ).toEqual(['/vm'])
    expect(
      visibleNavGroups({ views: ['statistics'], role: 'admin' })[0].items.map(
        (i) => i.url
      )
    ).toEqual(['/statistics'])
  })

  it('does not treat an explicit empty view list as unrestricted', () => {
    expect(navGroupsFor([])).toEqual([])
  })

  it('shows only routes named by the panel capability list', () => {
    const groups = navGroupsFor(['overview', 'logs'])
    const urls = groups.flatMap((group) => group.items.map((item) => item.url))

    expect(urls).toEqual(['/overview', '/logs'])
  })

  it('keeps the monitoring pages together in hub order', () => {
    // A stale `usage` capability from an older server must not resurrect the removed page.
    const groups = navGroupsFor([
      'usage',
      'logs',
      'statistics',
      'overview',
      'vm',
    ])

    expect(groups[0].title).toBe('监控')
    expect(groups[0].items.map((item) => item.url)).toEqual([
      '/overview',
      '/statistics',
      '/logs',
    ])
    expect(groups[1].items.map((item) => item.url)).toEqual(['/vm'])
  })

  it('lands each role on 总览, else 虚拟机, else its first page', () => {
    expect(homePathFor(null)).toBe('/overview')
    expect(homePathFor(['overview', 'cluster', 'logs', 'vm'])).toBe('/overview')
    expect(homePathFor(['vm', 'proxies', 'keys', 'logs'])).toBe('/vm')
    expect(homePathFor(['keys', 'logs'])).toBe('/logs')
    expect(homePathFor(['billing'])).toBe('/welcome')
    expect(homePathFor([])).toBe('/welcome')
  })

  it('shows nothing until /me arrives and nothing for an unknown role', () => {
    expect(visibleNavGroups(null)).toEqual([])
    expect(visibleNavGroups(undefined)).toEqual([])
    expect(visibleNavGroups({ role: 'guest', views: ['overview'] })).toEqual([])
    expect(visibleNavGroups({ views: null })).toEqual([])
  })

  it('normalises /me before filtering the sidebar', () => {
    const urls = visibleNavGroups({
      role: 'user',
      views: ['/vm', 'keys'],
    }).flatMap((group) => group.items.map((item) => item.url))
    expect(urls).toEqual(['/vm', '/keys'])
    expect(visibleNavGroups({ role: 'admin', views: null })).toEqual(
      navGroupsFor(null)
    )
  })
})
