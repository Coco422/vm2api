import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  createFileRoute,
  redirect,
  useNavigate,
  useRouterState,
} from '@tanstack/react-router'
import { useAuthStore } from '@/stores/auth-store'
import { ApiError } from '@/lib/api'
import { resetPanelQuerySession } from '@/lib/query-session'
import { hasSession } from '@/lib/session'
import { AuthenticatedLayout } from '@/components/layout/authenticated-layout'
import {
  CardGridSkeleton,
  PageHeaderSkeleton,
  SectionSkeleton,
} from '@/components/page-skeletons'
import { AuthenticatedError } from '@/features/auth/authenticated-route-shell'
import { PanelCapabilitiesProvider } from '@/features/auth/capabilities'
import { meQueryOptions } from '@/features/auth/queries'
import { guardPanelRoute } from '@/features/auth/route-guard'
import { TenantAccountDialog } from '@/features/company/tenant-account-dialog'
import { FleetActions } from '@/features/fleet/fleet-actions'
import { onboardingQueryOptions } from '@/features/welcome/queries'

function AuthenticatedPending() {
  return (
    <AuthenticatedLayout>
      <main
        id='main-content'
        tabIndex={-1}
        aria-busy='true'
        className='mx-auto w-full max-w-7xl space-y-4 p-4'
      >
        <PageHeaderSkeleton />
        <CardGridSkeleton cards={4} />
        <SectionSkeleton rows={4} />
      </main>
    </AuthenticatedLayout>
  )
}

export const Route = createFileRoute('/_authenticated')({
  beforeLoad: async ({ context, location, preload }) => {
    if (!hasSession()) {
      // Bare console entry is the public welcome; deep links go to the sign-in page.
      if (location.pathname === '/') throw redirect({ to: '/welcome' })
      throw redirect({ to: '/login', search: { redirect: location.href } })
    }
    // 静态图表分包不含敏感数据，可在 ACL 校验（me）期间并行预热，不绕过任何接口权限检查。
    if (location.pathname === '/statistics') {
      void import('@/features/statistics/statistics-area-chart-loader')
        .then((m) => m.warmStatisticsAreaChart())
        .catch(() => undefined)
    }
    await guardPanelRoute({
      queryClient: context.queryClient,
      location,
      preload,
    })
  },
  pendingMs: 150,
  pendingMinMs: 0,
  pendingComponent: AuthenticatedPending,
  errorComponent: AuthenticatedError,
  component: Authenticated,
})

function Authenticated() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const onKernelPage = useRouterState({
    select: (state) => state.location.pathname === '/wrap',
  })
  const onOverviewPage = useRouterState({
    select: (state) =>
      state.matches.some(
        (match) => match.routeId === '/_authenticated/overview'
      ),
  })
  const meQuery = useQuery(meQueryOptions())
  const isAdmin = meQuery.data?.role === 'admin'
  const onboarding = useQuery(onboardingQueryOptions())
  const [accountOpen, setAccountOpen] = useState(false)
  const setMe = useAuthStore((s) => s.setMe)
  const signOut = useAuthStore((s) => s.signOut)
  const sessionExpired =
    meQuery.error instanceof ApiError && meQuery.error.status === 401
  useEffect(() => {
    if (meQuery.data) setMe(meQuery.data)
  }, [meQuery.data, setMe])
  useEffect(() => {
    if (sessionExpired) {
      signOut()
      void resetPanelQuerySession(queryClient)
      navigate({ to: '/login' })
    }
  }, [meQuery.error, signOut, queryClient, navigate])
  const needsGuide =
    onboarding.data?.role !== 'user' && onboarding.data?.guide_used === false
  useEffect(() => {
    if (needsGuide && !sessionExpired) {
      void navigate({ to: '/welcome', search: { setup: true }, replace: true })
    }
  }, [needsGuide, sessionExpired, navigate])
  if (sessionExpired) {
    return null
  }
  const me = meQuery.data
  const canManageAccount = me?.capabilities?.includes('account.manage')
  return (
    <PanelCapabilitiesProvider>
      <AuthenticatedLayout
        onAccountSettings={
          canManageAccount ? () => setAccountOpen(true) : undefined
        }
        headerActions={
          onKernelPage ? null : (
            <FleetActions
              onRefresh={
                onOverviewPage && isAdmin
                  ? async (qc) => {
                      const { refreshOverviewGemini } =
                        await import('@/features/overview/refresh')
                      await refreshOverviewGemini(qc, true)
                    }
                  : undefined
              }
            />
          )
        }
      />
      {me && accountOpen && canManageAccount && (
        <TenantAccountDialog
          currentUsername={me.user}
          onClose={() => setAccountOpen(false)}
        />
      )}
    </PanelCapabilitiesProvider>
  )
}
