import { useMemo, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
    AppBridgeMcpBulkReview,
    AppBridgeMcpReviewDecision,
    AppBridgeMcpReviewResponse,
    AppBridgeMcpReviewServer,
    AppBridgeMcpReviewTool,
    AppBridgeMcpToolVersion
} from '@hapi/protocol/appBridge'
import { ApiError } from '@/api/client'
import { SettingsChoiceGroup, SettingsPageContent, SettingsSection, SettingsSwitch } from '@/components/settings/SettingsPrimitives'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { SelectControl } from '@/components/ui/select-control'
import { useAppContext } from '@/lib/app-context'
import {
    buildMcpBulkReview,
    buildMcpBulkRows,
    countMcpBulkChoices,
    filterMcpReviewServers,
    firstDescriptionLine,
    formatMcpInputSchema,
    getMcpVersionStatusKind,
    hasChangedPendingVersion,
    isMcpVersionCarriedOver,
    isMcpVersionUndecided,
    looksLikeCodeExecution,
    MCP_BULK_CHOICES,
    mcpBulkRowKey,
    parseMcpBulkUnknown,
    type McpBulkChoice,
    type McpReviewFilter,
    type McpVersionStatusKind
} from '@/lib/appBridgeMcpReview'
import { queryKeys } from '@/lib/query-keys'
import { formatAbsoluteDateTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'
import { useAppBridgeOverviewQuery, useAppBridgeMcpReviewQuery } from '@/hooks/useAppBridgeQueries'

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
        { key: 'reset', current: kind === 'pending' || props.version.autoApproved, run: () => props.onDecide({ decision: 'reset', ...props.target }) },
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
                {version.autoApproved ? (
                    <span data-testid="mcp-auto-approved" className={`${badgeBase} border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-[var(--app-hint)]`}>
                        {t('settings.apps.mcp.autoApproved')}
                    </span>
                ) : null}
                {isMcpVersionCarriedOver(version) ? (
                    <span data-testid="mcp-carried-over" className={`${badgeBase} border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-[var(--app-hint)]`}>
                        {t('settings.apps.mcp.carriedOver')}
                    </span>
                ) : null}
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

type BulkResult = { kind: 'saved'; count: number } | { kind: 'changed'; tools: string[] } | { kind: 'error' }

function BulkReviewPanel(props: {
    server: AppBridgeMcpReviewServer
    busy: boolean
    onSubmit: (bulk: AppBridgeMcpBulkReview) => void
    onCancel: () => void
}) {
    const { t } = useTranslation()
    const rows = useMemo(() => buildMcpBulkRows(props.server), [props.server])
    // Keyed by tool + fingerprint so a refetch with new versions falls back to fresh suggestions.
    const [overrides, setOverrides] = useState<Record<string, McpBulkChoice>>({})
    const choiceOf = (row: (typeof rows)[number]) => overrides[mcpBulkRowKey(row)] ?? row.suggested
    const counts = countMcpBulkChoices(rows.map(choiceOf))
    const summary = MCP_BULK_CHOICES
        .filter((choice) => counts[choice] > 0)
        .map((choice) => t(`settings.apps.mcp.bulk.count.${choice}`, { n: counts[choice] }))
        .join(', ')
    const submit = (forceReject: boolean) => props.onSubmit(buildMcpBulkReview(props.server.id, rows.map((row) => ({
        toolName: row.toolName,
        fingerprint: row.version.fingerprint,
        choice: forceReject ? 'reject' : choiceOf(row),
    }))))

    return (
        <div data-testid="mcp-bulk-panel" className="space-y-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] p-3 shadow-sm">
            <div className="text-sm font-medium text-[var(--app-fg)]">{t('settings.apps.mcp.bulk.title', { n: rows.length })}</div>
            <div className="text-xs leading-snug text-[var(--app-hint)]">{t('settings.apps.mcp.bulk.hint')}</div>
            {rows.length === 0 ? (
                <div className="text-sm text-[var(--app-hint)]">{t('settings.apps.mcp.bulk.empty')}</div>
            ) : (
                <ul className="divide-y divide-[var(--app-divider)] rounded-lg border border-[var(--app-border)]">
                    {rows.map((row) => {
                        const flagged = row.suggested === 'script' || row.suggested === 'reject'
                        const preview = firstDescriptionLine(row.version.description)
                        return (
                            <li
                                key={mcpBulkRowKey(row)}
                                data-testid="mcp-bulk-row"
                                data-tool={row.toolName}
                                data-flagged={flagged ? 'true' : undefined}
                                className={`flex flex-wrap items-start justify-between gap-2 px-2.5 py-2 ${flagged ? 'bg-amber-500/10' : ''}`}
                            >
                                <div className="min-w-0 flex-1">
                                    <div className="break-all font-mono text-xs font-semibold text-[var(--app-fg)]">{row.toolName}</div>
                                    {/* Untrusted third-party text: plain text only. */}
                                    {preview ? <div className="truncate text-xs text-[var(--app-fg)]" title={preview}>{preview}</div> : null}
                                    <div className="text-[11px] text-[var(--app-hint)]">{t(`settings.apps.mcp.suggest.${row.suggestion.code}`)}</div>
                                </div>
                                <SelectControl
                                    aria-label={t('settings.apps.mcp.bulk.choiceFor', { tool: row.toolName })}
                                    value={choiceOf(row)}
                                    disabled={props.busy}
                                    onChange={(event) => {
                                        const choice = event.target.value as McpBulkChoice
                                        setOverrides((current) => ({ ...current, [mcpBulkRowKey(row)]: choice }))
                                    }}
                                    containerClassName="w-52 shrink-0"
                                    className="rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] py-1 pl-2 text-xs text-[var(--app-fg)]"
                                >
                                    {MCP_BULK_CHOICES.map((choice) => (
                                        <option key={choice} value={choice}>{t(`settings.apps.mcp.bulk.choice.${choice}`)}</option>
                                    ))}
                                </SelectControl>
                            </li>
                        )
                    })}
                </ul>
            )}
            {summary ? (
                <div data-testid="mcp-bulk-summary" className="text-xs font-medium text-[var(--app-fg)]">
                    {t('settings.apps.mcp.bulk.summary', { summary })}
                </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
                <button type="button" className={actionClass} disabled={props.busy || rows.length === 0} onClick={() => submit(false)}>
                    {t('settings.apps.mcp.bulk.approve')}
                </button>
                <button type="button" className={`${actionClass} text-red-600 dark:text-red-400`} disabled={props.busy || rows.length === 0} onClick={() => submit(true)}>
                    {t('settings.apps.mcp.bulk.rejectAll')}
                </button>
                <button type="button" className={actionClass} disabled={props.busy} onClick={props.onCancel}>
                    {t('settings.apps.mcp.bulk.cancel')}
                </button>
            </div>
        </div>
    )
}

function ServerReview(props: { server: AppBridgeMcpReviewServer; busy: boolean; onDecide: Decide }) {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const { server } = props
    const names = server.names.filter((name) => name.trim()).join(', ')
    const hasPendingNewest = server.tools.some((tool) => isMcpVersionUndecided(tool.versions[0]))
    const [bulkOpen, setBulkOpen] = useState(false)
    const [bulkResult, setBulkResult] = useState<BulkResult | null>(null)
    const [confirmCarryOver, setConfirmCarryOver] = useState(false)

    const setReview = (review: AppBridgeMcpReviewResponse) =>
        queryClient.setQueryData<AppBridgeMcpReviewResponse>(queryKeys.appBridgeMcpReview, review)
    const refetch = () => void queryClient.invalidateQueries({ queryKey: queryKeys.appBridgeMcpReview })

    const bulkMutation = useMutation({
        mutationFn: async (bulk: AppBridgeMcpBulkReview) => {
            if (!api) throw new Error('API unavailable')
            return await api.bulkReviewAppBridgeMcpTools(bulk)
        },
        onMutate: () => setBulkResult(null),
        onSuccess: (review, bulk) => {
            setReview(review)
            setBulkOpen(false)
            setBulkResult({ kind: 'saved', count: bulk.items.length })
        },
        onError: (error) => {
            // Nothing was applied; show the hub's current versions so the panel offers the new text.
            setBulkResult(error instanceof ApiError && error.status === 404
                ? { kind: 'changed', tools: parseMcpBulkUnknown(error.body) }
                : { kind: 'error' })
            refetch()
        },
    })

    const carryOverMutation = useMutation({
        mutationFn: async (carryOverApprovals: boolean) => {
            if (!api) throw new Error('API unavailable')
            return await api.updateAppBridgeMcpServerSettings({ serverId: server.id, carryOverApprovals })
        },
        onSuccess: (review) => {
            setCarriedOverCount(review.carriedOverCount ?? null)
            setReview(review)
        },
        onError: refetch,
    })
    const [carriedOverCount, setCarriedOverCount] = useState<number | null>(null)

    const busy = props.busy || bulkMutation.isPending
    return (
        <section data-testid="mcp-server">
            <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                    <h2 className="mb-1 break-all font-mono text-base font-semibold text-[var(--app-fg)]">{server.id}</h2>
                    {names ? (
                        <p className="text-sm text-[var(--app-hint)]">{t('settings.apps.mcp.reportedNames', { names })}</p>
                    ) : null}
                </div>
                {hasPendingNewest && !bulkOpen ? (
                    <button
                        type="button"
                        className={actionClass}
                        disabled={busy}
                        onClick={() => { setBulkResult(null); setBulkOpen(true) }}
                    >
                        {t('settings.apps.mcp.bulk.open')}
                    </button>
                ) : null}
            </div>
            <div className="mb-2 overflow-hidden rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-sm">
                <SettingsSwitch
                    label={t('settings.apps.mcp.carryOver.label')}
                    description={t('settings.apps.mcp.carryOver.description')}
                    checked={server.carryOverApprovals}
                    disabled={carryOverMutation.isPending}
                    onChange={(checked) => {
                        if (checked) setConfirmCarryOver(true)
                        else carryOverMutation.mutate(false)
                    }}
                />
                {carryOverMutation.isError && carryOverMutation.variables === false ? (
                    <div role="alert" className="px-3 pb-2 text-xs text-red-600 dark:text-red-400">{t('settings.apps.mcp.carryOver.error')}</div>
                ) : null}
            </div>
            {carriedOverCount !== null && carriedOverCount > 0 ? (
                <div role="status" className="mb-2 text-sm text-emerald-700 dark:text-emerald-300">
                    {t('settings.apps.mcp.carryOver.applied', { n: carriedOverCount })}
                </div>
            ) : null}
            {bulkResult?.kind === 'saved' ? (
                <div role="status" className="mb-2 text-sm text-emerald-700 dark:text-emerald-300">
                    {t('settings.apps.mcp.bulk.saved', { n: bulkResult.count })}
                </div>
            ) : null}
            {bulkResult?.kind === 'changed' ? (
                <div role="alert" className="mb-2 text-sm text-red-600 dark:text-red-400">
                    {bulkResult.tools.length > 0
                        ? t('settings.apps.mcp.bulk.changed', { tools: bulkResult.tools.join(', ') })
                        : t('settings.apps.mcp.bulk.changedUnknown')}
                </div>
            ) : null}
            {bulkResult?.kind === 'error' ? (
                <div role="alert" className="mb-2 text-sm text-red-600 dark:text-red-400">{t('settings.apps.mcp.bulk.error')}</div>
            ) : null}
            {bulkOpen ? (
                <div className="mb-2">
                    <BulkReviewPanel
                        server={server}
                        busy={busy}
                        onSubmit={(bulk) => bulkMutation.mutate(bulk)}
                        onCancel={() => { setBulkOpen(false); setBulkResult(null) }}
                    />
                </div>
            ) : null}
            <div className="overflow-hidden rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-sm divide-y divide-[var(--app-divider)]">
                {server.tools.map((tool) => (
                    <ToolReview key={tool.name} serverId={server.id} tool={tool} busy={busy} onDecide={props.onDecide} />
                ))}
            </div>
            <ConfirmDialog
                isOpen={confirmCarryOver}
                onClose={() => setConfirmCarryOver(false)}
                title={t('settings.apps.mcp.carryOver.confirmTitle')}
                description={t('settings.apps.mcp.carryOver.confirmDescription', { server: server.id })}
                confirmLabel={t('settings.apps.mcp.carryOver.confirm')}
                confirmingLabel={t('settings.apps.mcp.carryOver.confirming')}
                onConfirm={async () => {
                    try {
                        await carryOverMutation.mutateAsync(true)
                    } catch {
                        throw new Error(t('settings.apps.mcp.carryOver.error'))
                    }
                }}
                isPending={carryOverMutation.isPending}
                destructive
            />
        </section>
    )
}

export default function SettingsAppsMcpReviewPage() {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const [filter, setFilter] = useState<McpReviewFilter>('all')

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
