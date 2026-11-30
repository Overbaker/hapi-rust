import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { AppBridgeEndpointSummary, AppBridgeSessionTargetsResponse } from '@hapi/protocol/appBridge'
import type { ApiClient } from '@/api/client'
import { CheckIcon } from '@/components/settings/SettingsPrimitives'
import {
    formatAppEndpointLabel,
    nextAppTargetSelection,
    shouldShowAppTargetSelector,
    summarizeAppTargets
} from '@/lib/appBridgeTargets'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

// The hub has no SSE event for endpoint changes. Poll quickly once the
// feature is in use, slowly otherwise so sessions of users without a paired
// workstation stay cheap; window focus (coming back from Rhino/Revit) also
// refetches.
const ACTIVE_POLL_MS = 5_000
const IDLE_POLL_MS = 30_000
const POPOVER_WIDTH = 288
const VIEWPORT_MARGIN = 12

function AppWindowIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="M3 9h18" />
            <path d="m9 13 3 2-3 2" />
        </svg>
    )
}

function EndpointOption(props: {
    endpoint: AppBridgeEndpointSummary
    selected: boolean
    multi: boolean
    disabled: boolean
    onSelect: () => void
}) {
    const { t } = useTranslation()
    const { endpoint } = props
    const detail = [endpoint.label, endpoint.machineName].filter((part, index, parts) => part && parts.indexOf(part) === index).join(' · ')
    return (
        <button
            type="button"
            role={props.multi ? 'menuitemcheckbox' : 'menuitemradio'}
            aria-checked={props.selected}
            disabled={props.disabled}
            onClick={props.onSelect}
            className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[var(--app-subtle-bg)] disabled:opacity-60"
        >
            <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium text-[var(--app-fg)]">
                        {formatAppEndpointLabel(endpoint, t('appBridge.noDocument'))}
                    </span>
                    {endpoint.paused ? (
                        <span className="shrink-0 rounded-full border border-[var(--app-border)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-[var(--app-hint)]">
                            {t('appBridge.paused')}
                        </span>
                    ) : null}
                </span>
                {detail ? <span className="mt-0.5 block truncate text-xs text-[var(--app-hint)]">{detail}</span> : null}
            </span>
            {props.selected ? <CheckIcon className="h-4 w-4 shrink-0 text-[var(--app-link)]" /> : null}
        </button>
    )
}

/**
 * Compact session-header control for the desktop app window(s) this session
 * controls. Renders nothing until the namespace has a connected app window
 * or the session already has targets.
 */
export function AppTargetSelector(props: { api: ApiClient | null; sessionId: string }) {
    const { api, sessionId } = props
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const menuId = useId()
    const anchorRef = useRef<HTMLButtonElement | null>(null)
    const popoverRef = useRef<HTMLDivElement | null>(null)
    const [open, setOpen] = useState(false)
    const [multiRequested, setMultiRequested] = useState(false)
    const [position, setPosition] = useState<{ top: number; left: number; width: number } | null>(null)

    const queryKey = queryKeys.sessionAppTargets(sessionId)
    const query = useQuery({
        queryKey,
        queryFn: async () => {
            if (!api) throw new Error('API unavailable')
            return await api.getSessionAppTargets(sessionId)
        },
        enabled: Boolean(api),
        retry: false,
        staleTime: 0,
        refetchOnWindowFocus: true,
        refetchInterval: (current) => (open || shouldShowAppTargetSelector(current.state.data) ? ACTIVE_POLL_MS : IDLE_POLL_MS),
    })

    const mutation = useMutation({
        mutationFn: async (endpointIds: string[]) => {
            if (!api) throw new Error('API unavailable')
            return await api.setSessionAppTargets(sessionId, endpointIds)
        },
        onSuccess: (data) => {
            queryClient.setQueryData<AppBridgeSessionTargetsResponse>(queryKey, data)
        },
        // A 404 means a picked window just went away: show the live list again.
        onError: () => void queryClient.invalidateQueries({ queryKey }),
    })

    const place = useCallback(() => {
        const anchor = anchorRef.current
        if (!anchor) return
        const rect = anchor.getBoundingClientRect()
        const width = Math.min(POPOVER_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2)
        const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.right - width, window.innerWidth - VIEWPORT_MARGIN - width))
        setPosition({ top: rect.bottom + 6, left, width })
    }, [])

    useLayoutEffect(() => {
        if (!open) return
        place()
        window.addEventListener('resize', place)
        return () => window.removeEventListener('resize', place)
    }, [open, place])

    useEffect(() => {
        if (!open) return
        const onPointerDown = (event: PointerEvent) => {
            const target = event.target as Node | null
            if (popoverRef.current?.contains(target) || anchorRef.current?.contains(target)) return
            setOpen(false)
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                setOpen(false)
                anchorRef.current?.focus()
            }
        }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
            document.removeEventListener('pointerdown', onPointerDown)
            document.removeEventListener('keydown', onKeyDown)
        }
    }, [open])

    const data = query.data
    if (!data || !shouldShowAppTargetSelector(data)) return null

    const { endpointIds, endpoints } = data
    // More than one target can only be edited as a set.
    const multi = multiRequested || endpointIds.length > 1
    const summary = summarizeAppTargets(endpointIds, endpoints)
    const offlineIds = endpointIds.filter((id) => !endpoints.some((endpoint) => endpoint.id === id))

    const summaryLabel = summary.kind === 'automatic'
        ? t('appBridge.target.automatic')
        : summary.kind === 'offline'
            ? t('appBridge.target.offline')
            : `${formatAppEndpointLabel(summary.primary, t('appBridge.noDocument'))}${summary.extraCount > 0 ? ` +${summary.extraCount}` : ''}`
    const buttonTitle = `${t('appBridge.target.label')}: ${summaryLabel}`
    const highlighted = summary.kind !== 'automatic'

    const apply = (next: string[]) => {
        mutation.mutate(next)
        if (!multi) setOpen(false)
    }

    return (
        <>
            <button
                type="button"
                ref={anchorRef}
                data-testid="app-target-selector"
                onClick={() => {
                    mutation.reset()
                    setOpen((value) => !value)
                }}
                aria-haspopup="menu"
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                aria-label={buttonTitle}
                title={buttonTitle}
                className={`flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-full px-1.5 text-xs transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)] sm:px-2.5 ${
                    summary.kind === 'offline'
                        ? 'text-amber-600 dark:text-amber-400'
                        : highlighted ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)]'
                }`}
            >
                <AppWindowIcon className="shrink-0" />
                <span className="hidden max-w-[11rem] truncate sm:inline">{summaryLabel}</span>
            </button>

            {open && position ? (
                <div
                    ref={popoverRef}
                    id={menuId}
                    role="menu"
                    aria-label={t('appBridge.target.label')}
                    style={{ position: 'fixed', top: position.top, left: position.left, width: position.width }}
                    className="z-50 overflow-hidden rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-lg"
                >
                    <div className="px-3 pb-1 pt-2.5 text-xs font-medium text-[var(--app-hint)]">{t('appBridge.target.label')}</div>
                    <div className="max-h-[50vh] overflow-y-auto">
                        <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={endpointIds.length === 0}
                            disabled={mutation.isPending}
                            onClick={() => {
                                mutation.mutate([])
                                setMultiRequested(false)
                                setOpen(false)
                            }}
                            className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[var(--app-subtle-bg)] disabled:opacity-60"
                        >
                            <span className="min-w-0 flex-1">
                                <span className="block text-sm font-medium text-[var(--app-fg)]">{t('appBridge.target.automatic')}</span>
                                <span className="mt-0.5 block text-xs text-[var(--app-hint)]">{t('appBridge.target.automaticHint')}</span>
                            </span>
                            {endpointIds.length === 0 ? <CheckIcon className="h-4 w-4 shrink-0 text-[var(--app-link)]" /> : null}
                        </button>
                        {endpoints.map((endpoint) => (
                            <EndpointOption
                                key={endpoint.id}
                                endpoint={endpoint}
                                selected={endpointIds.includes(endpoint.id)}
                                multi={multi}
                                disabled={mutation.isPending}
                                // Windows that went away cannot be sent back to the hub.
                                onSelect={() => apply(nextAppTargetSelection(
                                    endpointIds.filter((id) => !offlineIds.includes(id)),
                                    endpoint.id,
                                    multi
                                ))}
                            />
                        ))}
                        {endpoints.length === 0 ? (
                            <div className="px-3 py-2 text-xs text-[var(--app-hint)]">{t('appBridge.target.noneConnected')}</div>
                        ) : null}
                    </div>
                    {offlineIds.length > 0 ? (
                        <div className="border-t border-[var(--app-divider)] px-3 py-2 text-xs text-amber-600 dark:text-amber-400">
                            {t('appBridge.target.offlineHint', { n: offlineIds.length })}
                        </div>
                    ) : null}
                    {mutation.isError ? (
                        <div role="alert" className="border-t border-[var(--app-divider)] px-3 py-2 text-xs text-red-600 dark:text-red-400">
                            {t('appBridge.target.error')}
                        </div>
                    ) : null}
                    {endpoints.length > 1 ? (
                        <label className="flex cursor-pointer items-center gap-2 border-t border-[var(--app-divider)] px-3 py-2 text-xs text-[var(--app-fg)]">
                            <input
                                type="checkbox"
                                checked={multi}
                                // Dropping back to single-select needs a single target first.
                                disabled={endpointIds.length > 1}
                                onChange={(event) => setMultiRequested(event.target.checked)}
                            />
                            <span>{t('appBridge.target.multi')}</span>
                        </label>
                    ) : null}
                </div>
            ) : null}
        </>
    )
}
