import { useState, type FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import {
    APP_BRIDGE_APPS,
    APP_BRIDGE_APP_LABELS,
    type AppBridgeApp,
    type AppBridgeEndpointSummary,
    type AppBridgeOverview,
    type AppBridgeTokenSummary
} from '@hapi/protocol/appBridge'
import { ApiError, type AppBridgePairResult } from '@/api/client'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ChevronRightIcon, SettingsPageContent, SettingsSection, SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import { useAppContext } from '@/lib/app-context'
import { countPendingMcpVersions } from '@/lib/appBridgeMcpReview'
import { formatAppEndpointLabel } from '@/lib/appBridgeTargets'
import { queryKeys } from '@/lib/query-keys'
import { formatAbsoluteDateTime, formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'
import { useAppBridgeMcpReviewQuery, useAppBridgeOverviewQuery } from './appBridgeQueries'

const CODE_LENGTH = 6
const LABEL_MAX_LENGTH = 80

const inputClass = 'w-full rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1.5 text-sm text-[var(--app-fg)] outline-none focus:border-[var(--app-link)] disabled:opacity-60'
const emptyClass = 'px-3 py-3 text-sm text-[var(--app-hint)]'

function pairErrorKey(error: unknown): string {
    if (error instanceof ApiError) {
        if (error.code === 'rate_limited' || error.status === 429) return 'settings.apps.pair.error.rateLimited'
        if (error.code === 'invalid_code' || error.status === 404) return 'settings.apps.pair.error.invalidCode'
    }
    return 'settings.apps.pair.error.generic'
}

function PairForm() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const [code, setCode] = useState('')
    const [label, setLabel] = useState(() => t('settings.apps.pair.defaultLabel'))
    const [paired, setPaired] = useState<AppBridgePairResult | null>(null)

    const mutation = useMutation({
        mutationFn: async (input: { code: string; label: string }) => {
            if (!api) throw new Error('API unavailable')
            return await api.pairAppBridge(input.code, input.label)
        },
        onMutate: () => setPaired(null),
        onSuccess: (result) => {
            setPaired(result)
            setCode('')
            void queryClient.invalidateQueries({ queryKey: queryKeys.appBridges })
        },
    })

    const trimmedLabel = label.trim()
    const canSubmit = code.length === CODE_LENGTH && trimmedLabel.length > 0 && !mutation.isPending

    function submit(event: FormEvent) {
        event.preventDefault()
        if (!canSubmit) return
        mutation.mutate({ code, label: trimmedLabel })
    }

    return (
        <form onSubmit={submit} className="space-y-3 px-3 py-3">
            <div className="grid gap-3 sm:grid-cols-[9rem_1fr]">
                <label className="block">
                    <span className="mb-1 block text-xs font-medium text-[var(--app-fg)]">{t('settings.apps.pair.code')}</span>
                    <input
                        value={code}
                        onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, CODE_LENGTH))}
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        placeholder="000000"
                        disabled={mutation.isPending}
                        className={`${inputClass} font-mono tracking-[0.3em]`}
                    />
                </label>
                <label className="block">
                    <span className="mb-1 block text-xs font-medium text-[var(--app-fg)]">{t('settings.apps.pair.label')}</span>
                    <input
                        value={label}
                        onChange={(event) => setLabel(event.target.value)}
                        maxLength={LABEL_MAX_LENGTH}
                        placeholder={t('settings.apps.pair.labelPlaceholder')}
                        disabled={mutation.isPending}
                        className={inputClass}
                    />
                </label>
            </div>
            <div className="flex justify-end">
                <button
                    type="submit"
                    disabled={!canSubmit}
                    className="rounded-lg bg-[var(--app-button)] px-3 py-2 text-sm font-medium text-[var(--app-button-text)] disabled:opacity-50"
                >
                    {mutation.isPending ? t('settings.apps.pair.submitting') : t('settings.apps.pair.submit')}
                </button>
            </div>
            {paired ? (
                <div role="status" className="rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-3 py-2 text-sm text-[var(--app-fg)]">
                    <div className="font-medium">{t('settings.apps.pair.nextStepTitle')}</div>
                    <div className="mt-0.5 text-xs leading-snug text-[var(--app-hint)]">
                        {t('settings.apps.pair.nextStep', {
                            app: paired.app === 'mcp' ? t('settings.apps.mcp.proxyName') : APP_BRIDGE_APP_LABELS[paired.app] ?? paired.app,
                            machine: paired.machineName || t('settings.apps.pair.thisComputer'),
                        })}
                    </div>
                </div>
            ) : null}
            {mutation.isError ? (
                <div role="alert" className="text-sm text-red-600 dark:text-red-400">{t(pairErrorKey(mutation.error))}</div>
            ) : null}
        </form>
    )
}

function TokenRow(props: { token: AppBridgeTokenSummary; onRevoke: () => void }) {
    const { t } = useTranslation()
    const { token } = props
    const lastSeen = token.lastSeenAt === null ? null : formatRelativeTime(token.lastSeenAt, t)
    const details = [
        t('settings.apps.workstations.pairedOn', { date: new Date(token.createdAt).toLocaleDateString() }),
        lastSeen ? t('settings.apps.workstations.lastSeen', { time: lastSeen }) : t('settings.apps.workstations.neverSeen'),
    ]
    return (
        <div className="flex min-h-12 items-center justify-between gap-3 px-3 py-3">
            <div className="min-w-0">
                <div className="truncate text-sm font-medium text-[var(--app-fg)]">{token.label}</div>
                <div
                    className="mt-0.5 text-xs leading-snug text-[var(--app-hint)]"
                    title={token.lastSeenAt === null ? undefined : formatAbsoluteDateTime(token.lastSeenAt) ?? undefined}
                >
                    {details.join(' · ')}
                </div>
            </div>
            <button
                type="button"
                onClick={props.onRevoke}
                aria-label={t('settings.apps.workstations.revokeNamed', { name: token.label })}
                className="shrink-0 rounded-lg border border-[var(--app-border)] px-2.5 py-1.5 text-xs font-medium text-red-600 transition-colors hover:bg-[var(--app-subtle-bg)] dark:text-red-400"
            >
                {t('settings.apps.workstations.revoke')}
            </button>
        </div>
    )
}

function endpointDetail(endpoint: AppBridgeEndpointSummary): string {
    const server = endpoint.mcpServer
        ? [endpoint.mcpServer.id, endpoint.mcpServer.version].filter(Boolean).join(' ')
        : ''
    return [server, endpoint.machineName, endpoint.label]
        .filter((part, index, parts) => part && parts.indexOf(part) === index)
        .join(' · ')
}

/** Hub admins only: entry to the third-party MCP tool review with the number of versions waiting. */
function McpReviewLink() {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const review = useAppBridgeMcpReviewQuery(true)
    const pending = countPendingMcpVersions(review.data)
    return (
        <SettingsSection>
            <button
                type="button"
                onClick={() => navigate({ to: '/settings/apps/mcp-review' })}
                className="flex min-h-12 w-full items-center gap-3 px-3 py-3 text-left transition-colors hover:bg-[var(--app-subtle-bg)]"
            >
                <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-[var(--app-fg)]">{t('settings.apps.mcp.title')}</span>
                    <span className="mt-0.5 block text-xs text-[var(--app-hint)]">{t('settings.apps.mcp.linkHint')}</span>
                </span>
                {pending > 0 ? (
                    <span
                        data-testid="mcp-pending-badge"
                        className="shrink-0 rounded-full bg-amber-500 px-2 py-0.5 text-[11px] font-semibold leading-none text-white"
                    >
                        {t('settings.apps.mcp.pendingCount', { n: pending })}
                    </span>
                ) : null}
                <ChevronRightIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)]" />
            </button>
        </SettingsSection>
    )
}

export default function SettingsAppsPage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const [revoking, setRevoking] = useState<AppBridgeTokenSummary | null>(null)

    const query = useAppBridgeOverviewQuery()

    const revokeMutation = useMutation({
        mutationFn: async (tokenId: string) => {
            if (!api) throw new Error('API unavailable')
            await api.revokeAppBridge(tokenId)
        },
        onSettled: () => void queryClient.invalidateQueries({ queryKey: queryKeys.appBridges }),
    })

    const settingsMutation = useMutation({
        mutationFn: async (input: { app: AppBridgeApp; writeEnabled?: boolean; scriptEnabled?: boolean }) => {
            if (!api) throw new Error('API unavailable')
            const { app, ...patch } = input
            return await api.updateAppBridgeSettings(app, patch)
        },
        onSuccess: (overview) => {
            queryClient.setQueryData<AppBridgeOverview>(queryKeys.appBridges, overview)
        },
    })

    const overview = query.data

    return (
        <SettingsPageContent description={t('settings.apps.description')}>
            {overview?.isMcpReviewer ? <McpReviewLink /> : null}

            <SettingsSection title={t('settings.apps.pair.title')} description={t('settings.apps.pair.description')}>
                <PairForm />
            </SettingsSection>

            {!overview ? (
                <SettingsSection>
                    <div role={query.error ? 'alert' : undefined} className={emptyClass}>
                        {query.error ? t('settings.apps.error') : t('settings.apps.loading')}
                    </div>
                </SettingsSection>
            ) : (
                <>
                    <SettingsSection title={t('settings.apps.workstations.title')}>
                        {overview.tokens.length === 0 ? (
                            <div className={emptyClass}>{t('settings.apps.workstations.empty')}</div>
                        ) : overview.tokens.map((token) => (
                            <TokenRow key={token.id} token={token} onRevoke={() => setRevoking(token)} />
                        ))}
                    </SettingsSection>

                    <SettingsSection title={t('settings.apps.windows.title')}>
                        {overview.endpoints.length === 0 ? (
                            <div className={emptyClass}>{t('settings.apps.windows.empty')}</div>
                        ) : overview.endpoints.map((endpoint) => (
                            <div key={endpoint.id} data-testid="app-bridge-endpoint" className="flex min-h-12 items-center justify-between gap-3 px-3 py-3">
                                <div className="min-w-0">
                                    <div className="truncate text-sm font-medium text-[var(--app-fg)]">
                                        {formatAppEndpointLabel(endpoint, t('appBridge.noDocument'))}
                                    </div>
                                    <div className="mt-0.5 truncate text-xs leading-snug text-[var(--app-hint)]">
                                        {endpointDetail(endpoint)}
                                    </div>
                                </div>
                                {endpoint.paused ? (
                                    <span className="shrink-0 rounded-full border border-[var(--app-border)] px-2 py-0.5 text-[11px] font-medium leading-none text-[var(--app-hint)]">
                                        {t('appBridge.paused')}
                                    </span>
                                ) : null}
                            </div>
                        ))}
                    </SettingsSection>

                    <SettingsSection title={t('settings.apps.write.title')} description={t('settings.apps.write.description')}>
                        {APP_BRIDGE_APPS.map((app) => (
                            <SettingsSwitch
                                key={app}
                                label={t('settings.apps.write.toggle', { app: APP_BRIDGE_APP_LABELS[app] })}
                                description={t(`settings.apps.write.${app}`)}
                                checked={overview.settings[app]?.writeEnabled ?? false}
                                disabled={settingsMutation.isPending}
                                onChange={(writeEnabled) => settingsMutation.mutate({ app, writeEnabled })}
                            />
                        ))}
                        {settingsMutation.isError && settingsMutation.variables?.writeEnabled !== undefined ? (
                            <div role="alert" className="px-3 py-2 text-xs text-red-600 dark:text-red-400">{t('settings.apps.write.error')}</div>
                        ) : null}
                    </SettingsSection>

                    <SettingsSection title={t('settings.apps.script.title')} description={t('settings.apps.script.description')}>
                        {APP_BRIDGE_APPS.map((app) => (
                            <SettingsSwitch
                                key={app}
                                label={t('settings.apps.script.toggle', { app: APP_BRIDGE_APP_LABELS[app] })}
                                description={t('settings.apps.script.warning')}
                                checked={overview.settings[app]?.scriptEnabled ?? false}
                                disabled={settingsMutation.isPending}
                                onChange={(scriptEnabled) => settingsMutation.mutate({ app, scriptEnabled })}
                            />
                        ))}
                        {settingsMutation.isError && settingsMutation.variables?.scriptEnabled !== undefined ? (
                            <div role="alert" className="px-3 py-2 text-xs text-red-600 dark:text-red-400">{t('settings.apps.write.error')}</div>
                        ) : null}
                    </SettingsSection>
                </>
            )}

            <ConfirmDialog
                isOpen={revoking !== null}
                onClose={() => setRevoking(null)}
                title={t('settings.apps.workstations.revokeTitle')}
                description={t('settings.apps.workstations.revokeDescription', { name: revoking?.label ?? '' })}
                confirmLabel={t('settings.apps.workstations.revoke')}
                confirmingLabel={t('settings.apps.workstations.revoking')}
                onConfirm={async () => {
                    if (!revoking) return
                    try {
                        await revokeMutation.mutateAsync(revoking.id)
                    } catch {
                        throw new Error(t('settings.apps.workstations.revokeError'))
                    }
                }}
                isPending={revokeMutation.isPending}
                destructive
            />
        </SettingsPageContent>
    )
}
