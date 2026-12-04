import type { AppBridgeTokenSummary } from '@hapi/protocol/appBridge'
import { formatAbsoluteDateTime, formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'

export function PairedWorkstationDetails({ token }: { token: AppBridgeTokenSummary }) {
    const { t } = useTranslation()
    const lastSeen = token.lastSeenAt === null ? null : formatRelativeTime(token.lastSeenAt, t)
    const details = [
        t('settings.apps.workstations.pairedOn', { date: new Date(token.createdAt).toLocaleDateString() }),
        lastSeen ? t('settings.apps.workstations.lastSeen', { time: lastSeen }) : t('settings.apps.workstations.neverSeen'),
    ]
    return (
        <div className="min-w-0">
            <div className="truncate text-sm font-medium text-[var(--app-fg)]">{token.label}</div>
            <div
                className="mt-0.5 text-xs leading-snug text-[var(--app-hint)]"
                title={token.lastSeenAt === null ? undefined : formatAbsoluteDateTime(token.lastSeenAt) ?? undefined}
            >
                {details.join(' · ')}
            </div>
        </div>
    )
}
