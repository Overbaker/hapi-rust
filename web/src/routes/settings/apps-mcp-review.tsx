import { useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
    AppBridgeMcpReviewDecision,
    AppBridgeMcpReviewResponse,
    AppBridgeMcpReviewServer,
    AppBridgeMcpReviewTool,
    AppBridgeMcpToolVersion
} from '@hapi/protocol/appBridge'
import { ApiError } from '@/api/client'
import { SettingsChoiceGroup, SettingsPageContent, SettingsSection } from '@/components/settings/SettingsPrimitives'
import { useAppContext } from '@/lib/app-context'
import {
    filterMcpReviewServers,
    formatMcpInputSchema,
    getMcpVersionStatusKind,
    hasChangedPendingVersion,
    looksLikeCodeExecution,
    type McpReviewFilter,
    type McpVersionStatusKind
} from '@/lib/appBridgeMcpReview'
import { queryKeys } from '@/lib/query-keys'
import { formatAbsoluteDateTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'
import { useAppBridgeOverviewQuery, useAppBridgeMcpReviewQuery } from './appBridgeQueries'

type ToolRef = { serverId: string; toolName: string; fingerprint: string }
type Decide = (decision: AppBridgeMcpReviewDecision) => void

type ToolTier = NonNullable<AppBridgeMcpToolVersion['tier']>

const emptyClass = 'px-3 py-3 text-sm text-[var(--app-hint)]'
const badgeBase = 'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none'
const actionClass = 'rounded-lg border border-[var(--app-border)] px-2.5 py-1.5 text-xs font-medium text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] disabled:cursor-not-allowed disabled:opacity-50'

const STATUS_BADGE_CLASS: Record<McpVersionStatusKind, string> = {
    pending: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
    approvedRead: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    approvedWrite: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300',
    approvedWriteConfirm: 'border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300',
    approvedScript: 'border-violet-500/40 bg-violet-500/10 text-violet-700 dark:text-violet-300',
    rejected: 'border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300',
}

function formatDate(value: number | undefined): string {
    if (value === undefined) return ''
    return formatAbsoluteDateTime(value) ?? new Date(value).toISOString()
}

function StatusBadge(props: { version: AppBridgeMcpToolVersion }) {
    const { t } = useTranslation()
    const kind = getMcpVersionStatusKind(props.version)
    return (
        <span data-testid="mcp-status" className={`${badgeBase} ${STATUS_BADGE_CLASS[kind]}`}>
            {t(`settings.apps.mcp.status.${kind}`)}
        </span>
    )
}

function DetailLine(props: { label: string; value: string }) {
    if (!props.value) return null
    return (
        <div className="text-xs leading-snug">
            <span className="text-[var(--app-hint)]">{props.label}: </span>
            <span className="break-words text-[var(--app-fg)]">{props.value}</span>
        </div>
    )
}

function VersionActions(props: { target: ToolRef; version: AppBridgeMcpToolVersion; busy: boolean; onDecide: Decide }) {
    const { t } = useTranslation()
    const kind = getMcpVersionStatusKind(props.version)
    const approve = (tier: ToolTier, confirmInApp: boolean) =>
        props.onDecide({ decision: 'approve', ...props.target, tier, confirmInApp })
    const actions: Array<{ key: string; current: boolean; destructive?: boolean; run: () => void }> = [
        { key: 'approveRead', current: kind === 'approvedRead', run: () => approve('read', false) },
        { key: 'approveWrite', current: kind === 'approvedWrite', run: () => approve('write', false) },
        { key: 'approveWriteConfirm', current: kind === 'approvedWriteConfirm', run: () => approve('write', true) },
        { key: 'approveScript', current: kind === 'approvedScript', run: () => approve('script', true) },
        { key: 'reject', current: kind === 'rejected', destructive: true, run: () => props.onDecide({ decision: 'reject', ...props.target }) },
        { key: 'reset', current: kind === 'pending', run: () => props.onDecide({ decision: 'reset', ...props.target }) },
    ]
    return (
        <div className="flex flex-wrap gap-2">
            {actions.map((action) => (
                <button
                    key={action.key}
                    type="button"
                    disabled={props.busy || action.current}
                    onClick={action.run}
                    className={`${actionClass} ${action.destructive ? 'text-red-600 dark:text-red-400' : ''}`}
                >
                    {t(`settings.apps.mcp.action.${action.key}`)}
                </button>
            ))}
        </div>
    )
}

function VersionCard(props: { serverId: string; toolName: string; version: AppBridgeMcpToolVersion; busy: boolean; onDecide: Decide }) {
    const { t } = useTranslation()
    const { version } = props
    const reviewed = version.reviewedAt !== undefined
        ? [formatDate(version.reviewedAt), version.reviewedBy].filter(Boolean).join(' · ')
        : ''
    return (
        <div data-testid="mcp-tool-version" className="space-y-2 rounded-lg border border-[var(--app-border)] px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
                <StatusBadge version={version} />
                <span className="font-mono text-[11px] text-[var(--app-hint)]" title={version.fingerprint}>
                    {version.fingerprint.slice(0, 12)}
                </span>
            </div>
            {version.title ? (
                <div className="text-sm font-medium text-[var(--app-fg)]">{version.title}</div>
            ) : null}
            <div>
                <div className="mb-1 text-xs font-medium text-[var(--app-hint)]">{t('settings.apps.mcp.descriptionLabel')}</div>
                {/* Untrusted third-party text: plain text only, never markdown or HTML. */}
                <pre data-testid="mcp-description" className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--app-subtle-bg)] px-2 py-1.5 font-sans text-xs leading-relaxed text-[var(--app-fg)]">
                    {version.description || t('settings.apps.mcp.noDescription')}
                </pre>
            </div>
            <details>
                <summary className="cursor-pointer text-xs font-medium text-[var(--app-link)]">{t('settings.apps.mcp.inputSchema')}</summary>
                <pre className="mt-1 max-h-80 overflow-auto rounded-md bg-[var(--app-subtle-bg)] px-2 py-1.5 font-mono text-[11px] leading-snug text-[var(--app-fg)]">
                    {formatMcpInputSchema(version.inputSchema)}
                </pre>
            </details>
            <div className="space-y-0.5">
                <DetailLine label={t('settings.apps.mcp.serverVersions')} value={version.serverVersions.join(', ')} />
                <DetailLine label={t('settings.apps.mcp.reportedBy')} value={version.reportedBy.join(', ')} />
                <DetailLine label={t('settings.apps.mcp.firstSeen')} value={formatDate(version.firstSeenAt)} />
                <DetailLine label={t('settings.apps.mcp.lastSeen')} value={formatDate(version.lastSeenAt)} />
                <DetailLine label={t('settings.apps.mcp.reviewed')} value={reviewed} />
            </div>
            <VersionActions
                target={{ serverId: props.serverId, toolName: props.toolName, fingerprint: version.fingerprint }}
                version={version}
                busy={props.busy}
                onDecide={props.onDecide}
            />
        </div>
    )
}

function ToolReview(props: { serverId: string; tool: AppBridgeMcpReviewTool; busy: boolean; onDecide: Decide }) {
    const { t } = useTranslation()
    const { tool } = props
    const [newest, ...older] = tool.versions
    const changed = hasChangedPendingVersion(tool)
    const risky = looksLikeCodeExecution(tool)
    return (
        <div data-testid="mcp-tool" className="space-y-2 px-3 py-3">
            <div className="flex flex-wrap items-center gap-2">
                <span className="break-all font-mono text-sm font-semibold text-[var(--app-fg)]">{tool.name}</span>
                {risky ? (
                    <span className={`${badgeBase} border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300`}>
                        {t('settings.apps.mcp.codeExecution')}
                    </span>
                ) : null}
            </div>
            {risky ? (
                <div className="text-xs leading-snug text-red-700 dark:text-red-300">{t('settings.apps.mcp.codeExecutionHint')}</div>
            ) : null}
            {changed ? (
                <div role="note" className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-xs leading-snug text-amber-800 dark:text-amber-200">
                    {t('settings.apps.mcp.changed')}
                </div>
            ) : null}
            {newest ? (
                <VersionCard serverId={props.serverId} toolName={tool.name} version={newest} busy={props.busy} onDecide={props.onDecide} />
            ) : null}
            {older.length > 0 ? (
                <details>
                    <summary className="cursor-pointer text-xs font-medium text-[var(--app-link)]">
                        {t('settings.apps.mcp.olderVersions', { n: older.length })}
                    </summary>
                    <div className="mt-2 space-y-2">
                        {older.map((version) => (
                            <VersionCard
                                key={version.fingerprint}
                                serverId={props.serverId}
                                toolName={tool.name}
                                version={version}
                                busy={props.busy}
                                onDecide={props.onDecide}
                            />
                        ))}
                    </div>
                </details>
            ) : null}
        </div>
    )
}

function ServerReview(props: { server: AppBridgeMcpReviewServer; busy: boolean; onDecide: Decide }) {
    const { t } = useTranslation()
    const { server } = props
    const names = server.names.filter((name) => name.trim()).join(', ')
    return (
        <section data-testid="mcp-server">
            <h2 className="mb-1 break-all font-mono text-base font-semibold text-[var(--app-fg)]">{server.id}</h2>
            {names ? (
                <p className="mb-2 text-sm text-[var(--app-hint)]">{t('settings.apps.mcp.reportedNames', { names })}</p>
            ) : null}
            <div className="overflow-hidden rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-sm divide-y divide-[var(--app-divider)]">
                {server.tools.map((tool) => (
                    <ToolReview key={tool.name} serverId={server.id} tool={tool} busy={props.busy} onDecide={props.onDecide} />
                ))}
            </div>
        </section>
    )
}

export default function SettingsAppsMcpReviewPage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const [filter, setFilter] = useState<McpReviewFilter>('pending')

    const overviewQuery = useAppBridgeOverviewQuery()
    const isReviewer = overviewQuery.data?.isMcpReviewer === true
    const reviewQuery = useAppBridgeMcpReviewQuery(isReviewer)

    const mutation = useMutation({
        mutationFn: async (decision: AppBridgeMcpReviewDecision) => {
            if (!api) throw new Error('API unavailable')
            return await api.decideAppBridgeMcpTool(decision)
        },
        onSuccess: (review) => {
            queryClient.setQueryData<AppBridgeMcpReviewResponse>(queryKeys.appBridgeMcpReview, review)
        },
        // A version may have gone away (404) or changed under us; show the hub's current list.
        onError: () => void queryClient.invalidateQueries({ queryKey: queryKeys.appBridgeMcpReview }),
    })

    const forbidden = reviewQuery.error instanceof ApiError && reviewQuery.error.status === 403
    let body: ReactNode
    if (overviewQuery.data && (!isReviewer || forbidden)) {
        body = <SettingsSection><div className={emptyClass}>{t('settings.apps.mcp.notReviewer')}</div></SettingsSection>
    } else if (!reviewQuery.data) {
        const failed = Boolean(overviewQuery.error || reviewQuery.error)
        body = (
            <SettingsSection>
                <div role={failed ? 'alert' : undefined} className={emptyClass}>
                    {failed ? t('settings.apps.mcp.error') : t('settings.apps.loading')}
                </div>
            </SettingsSection>
        )
    } else {
        const servers = filterMcpReviewServers(reviewQuery.data.servers, filter)
        const sync = reviewQuery.data.reviewerSync
        const none = t('settings.apps.mcp.reviewers.none')
        body = (
            <>
                <SettingsSection>
                    <div className="space-y-1 text-xs text-[var(--app-hint)]">
                        <div>{t('settings.apps.mcp.reviewers.hub', { list: sync.hubReviewers.join(', ') || none })}</div>
                        {sync.portal.configured ? (
                            <div>
                                {t('settings.apps.mcp.reviewers.portal', {
                                    list: sync.portal.reviewers.join(', ') || none,
                                    time: sync.portal.lastSyncAt ? formatDate(sync.portal.lastSyncAt) : t('settings.apps.mcp.reviewers.never'),
                                })}
                                {sync.portal.lastError ? (
                                    <span className="ml-1 text-amber-600 dark:text-amber-400">
                                        {t('settings.apps.mcp.reviewers.error', { error: sync.portal.lastError })}
                                    </span>
                                ) : null}
                            </div>
                        ) : (
                            <div>{t('settings.apps.mcp.reviewers.portalOff')}</div>
                        )}
                    </div>
                </SettingsSection>
                <SettingsSection>
                    <SettingsChoiceGroup
                        label={t('settings.apps.mcp.filter')}
                        value={filter}
                        options={[
                            { value: 'pending', label: t('settings.apps.mcp.filter.pending') },
                            { value: 'all', label: t('settings.apps.mcp.filter.all') },
                        ]}
                        onChange={setFilter}
                    />
                </SettingsSection>
                {mutation.isError ? (
                    <div role="alert" className="text-sm text-red-600 dark:text-red-400">
                        {mutation.error instanceof ApiError && mutation.error.status === 404
                            ? t('settings.apps.mcp.decideNotFound')
                            : t('settings.apps.mcp.decideError')}
                    </div>
                ) : null}
                {servers.length === 0 ? (
                    <SettingsSection>
                        <div className={emptyClass}>
                            {filter === 'pending' ? t('settings.apps.mcp.emptyPending') : t('settings.apps.mcp.empty')}
                        </div>
                    </SettingsSection>
                ) : servers.map((server) => (
                    <ServerReview key={server.id} server={server} busy={mutation.isPending} onDecide={(decision) => mutation.mutate(decision)} />
                ))}
            </>
        )
    }

    return (
        <SettingsPageContent description={t('settings.apps.mcp.description')}>
            {body}
        </SettingsPageContent>
    )
}
