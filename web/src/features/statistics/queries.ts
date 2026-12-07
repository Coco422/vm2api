import { keepPreviousData, queryOptions } from '@tanstack/react-query'
import type {
  LeaderboardData,
  LeaderboardScope,
  StatisticsData,
  StatsDimension,
  StatsRange,
} from '@/types/panel-statistics'
import type {
  ActiveSessionsData,
  UsageLogsOverview,
} from '@/types/panel-usage-logs'
import { api } from '@/lib/api'
import {
  activeSessionsQueryOptions as logsActiveSessionsQueryOptions,
  USAGE_LOGS_QUERY_KEY,
} from '@/features/logs/queries'

const STATS_KEY = ['panel', 'statistics'] as const

export function usageOverviewQueryOptions(tz: string, global = false) {
  return queryOptions({
    queryKey: [
      ...USAGE_LOGS_QUERY_KEY,
      'overview',
      tz,
      ...(global ? ['global'] : []),
    ],
    queryFn: () =>
      api<UsageLogsOverview>(
        `/api/panel/usage-logs/overview?tz=${encodeURIComponent(tz)}${global ? '&visibility=global' : ''}`
      ),
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
    staleTime: 10_000,
  })
}

export function statisticsQueryOptions(
  range: StatsRange,
  dimension: StatsDimension,
  tz: string,
  global = false
) {
  return queryOptions({
    queryKey: [...STATS_KEY, 'chart', range, dimension, tz, global] as const,
    queryFn: () => {
      const qs = new URLSearchParams({ range, dimension, tz })
      if (global) qs.set('visibility', 'global')
      return api<StatisticsData>(`/api/panel/statistics?${qs.toString()}`)
    },
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    refetchInterval: range === 'today' ? 15_000 : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
  })
}

export function leaderboardQueryOptions(
  range: StatsRange,
  scope: LeaderboardScope,
  limit: number,
  tz: string,
  global = false
) {
  return queryOptions({
    queryKey: [
      ...STATS_KEY,
      'leaderboard',
      range,
      scope,
      limit,
      tz,
      global,
    ] as const,
    queryFn: () => {
      const qs = new URLSearchParams({
        range,
        scope,
        limit: String(limit),
        tz,
      })
      if (global) qs.set('visibility', 'global')
      return api<LeaderboardData>(
        `/api/panel/statistics/leaderboard?${qs.toString()}`
      )
    },
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
  })
}

export function activeSessionsQueryOptions(_minutes = 5, limit = 12) {
  return queryOptions({
    ...logsActiveSessionsQueryOptions(true, 5000),
    select: (data: ActiveSessionsData): ActiveSessionsData =>
      data.sessions.length > limit
        ? { ...data, sessions: data.sessions.slice(0, limit) }
        : data,
  })
}
