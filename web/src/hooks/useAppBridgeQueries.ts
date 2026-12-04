import { useQuery } from '@tanstack/react-query'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'

// No SSE event exists for bridge changes; react-query pauses the interval
// while the tab is hidden and refetches on focus.
const OVERVIEW_POLL_MS = 5_000
// Tool lists change rarely; reviewers mostly act on what they already see.
const REVIEW_POLL_MS = 30_000

export function useAppBridgeOverviewQuery(enabled = true) {
    const { api } = useAppContext()
    return useQuery({
        queryKey: queryKeys.appBridges,
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getAppBridgeOverview()
        },
        enabled: Boolean(api) && enabled,
        staleTime: 0,
        retry: false,
        refetchInterval: OVERVIEW_POLL_MS,
        refetchOnWindowFocus: true,
    })
}

/** Only hub admins may read the review list; pass the overview's `isMcpReviewer`. */
export function useAppBridgeMcpReviewQuery(isReviewer: boolean) {
    const { api } = useAppContext()
    return useQuery({
        queryKey: queryKeys.appBridgeMcpReview,
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getAppBridgeMcpReview()
        },
        enabled: Boolean(api) && isReviewer,
        staleTime: 0,
        retry: false,
        refetchInterval: REVIEW_POLL_MS,
        refetchOnWindowFocus: true,
    })
}
