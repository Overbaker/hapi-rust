import { useQuery } from '@tanstack/react-query'
import { CREATABLE_AGENT_FLAVORS, getFlavorLabel, type AgentFlavor, type AgentQuotasResponse } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { AgentFlavorIcon } from '@/components/AgentFlavorIcon'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

/** Preferred agent when the row itself (not an agent icon) is clicked. */
export const QUICK_CREATE_DEFAULT_AGENT: AgentFlavor = 'codex'

/**
 * Model requested for a one-click session, per agent (everything else default).
 * Claude `opus` is the CLI alias the model picker lists as "Opus 5.5".
 */
export const QUICK_CREATE_MODEL_BY_AGENT: Partial<Record<AgentFlavor, string>> = {
    claude: 'opus',
}

/**
 * Agents the machine reports as signed in: the runner's account probe says
 * `ok` (logged in) or `custom_provider` (API key / gateway). Only Codex, Claude
 * and Antigravity have a login probe, so other agents are never offered here.
 */
export function selectSignedInAgents(response: AgentQuotasResponse | undefined): AgentFlavor[] {
    return (response?.accounts ?? [])
        .filter((account) => account.available && (account.status === 'ok' || account.status === 'custom_provider'))
        .map((account) => account.agent)
        .filter((agent): agent is AgentFlavor => (CREATABLE_AGENT_FLAVORS as readonly string[]).includes(agent))
}

function PlusIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
    )
}

/**
 * First row of a folder group in the session list: a dashed box that creates a
 * session in that folder right away with default settings. Icons appear only
 * for agents signed in on that machine; clicking one creates with that agent.
 * The rest of the box uses Codex when signed in, else the first signed-in agent.
 */
export function SessionGroupQuickCreate(props: {
    api: ApiClient | null
    machineId: string | null
    /** Which agent is being created right now in this group, if any. */
    busyAgent: AgentFlavor | 'default' | null
    /** Another group is creating; keep this row inert meanwhile. */
    disabled: boolean
    error: string | null
    onCreate: (agent: AgentFlavor | undefined) => void
}) {
    const { t } = useTranslation()
    // Same cache as the composer's quota readout; the runner caches the probe too.
    const quotas = useQuery({
        queryKey: queryKeys.machineAgentQuotas(props.machineId ?? 'unknown'),
        queryFn: async () => {
            if (!props.api || !props.machineId) throw new Error('Machine unavailable')
            return await props.api.getMachineAgentQuotas(props.machineId)
        },
        enabled: Boolean(props.api && props.machineId),
        staleTime: 60_000,
        retry: false,
    })
    const agents = selectSignedInAgents(quotas.data)
    // The box uses Codex when it is signed in, else the first signed-in agent;
    // with no login information (loading / older runner) the hub default agent.
    const boxAgent: AgentFlavor | undefined = agents.includes(QUICK_CREATE_DEFAULT_AGENT)
        ? QUICK_CREATE_DEFAULT_AGENT
        : agents[0]
    const busy = props.busyAgent !== null
    const inert = busy || props.disabled

    return (
        <div className="pb-1">
            <div
                data-testid="session-group-quick-create-box"
                className={`flex w-full items-center rounded-lg border border-dashed border-[var(--app-border)] transition-colors hover:border-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] ${inert ? 'opacity-60' : ''}`}
            >
                <button
                    type="button"
                    data-testid="session-group-quick-create"
                    disabled={inert}
                    onClick={(event) => {
                        event.stopPropagation()
                        props.onCreate(boxAgent)
                    }}
                    title={boxAgent
                        ? t('sessions.group.quickCreateWith', { agent: getFlavorLabel(boxAgent) })
                        : t('sessions.group.quickCreate')}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-[var(--app-hint)] hover:text-[var(--app-link)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:cursor-wait"
                >
                    <PlusIcon className={`h-4 w-4 shrink-0 ${props.busyAgent === 'default' ? 'animate-pulse' : ''}`} />
                    <span className="truncate">{busy ? t('sessions.group.quickCreating') : t('sessions.group.quickCreate')}</span>
                </button>
                {agents.length > 0 ? (
                    <div className="flex shrink-0 items-center gap-0.5 pr-1.5" role="group" aria-label={t('sessions.group.quickCreateAgents')}>
                        {agents.map((agent) => (
                            <button
                                key={agent}
                                type="button"
                                data-testid={`session-group-quick-create-${agent}`}
                                disabled={inert}
                                onClick={(event) => {
                                    event.stopPropagation()
                                    props.onCreate(agent)
                                }}
                                title={t('sessions.group.quickCreateWith', { agent: getFlavorLabel(agent) })}
                                aria-label={t('sessions.group.quickCreateWith', { agent: getFlavorLabel(agent) })}
                                className={`group/agent flex h-7 w-7 items-center justify-center rounded-full transition-colors hover:bg-[var(--app-secondary-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:cursor-wait ${props.busyAgent === agent ? 'animate-pulse' : ''}`}
                            >
                                {/* Grows a little on hover / keyboard focus; still when disabled or with reduced motion. */}
                                <span
                                    data-testid="quick-create-agent-icon"
                                    className="flex transition-transform duration-150 ease-out group-hover/agent:scale-125 group-focus-visible/agent:scale-125 group-disabled/agent:scale-100 motion-reduce:transition-none motion-reduce:group-hover/agent:scale-100 motion-reduce:group-focus-visible/agent:scale-100"
                                >
                                    <AgentFlavorIcon flavor={agent} className="h-4 w-4" />
                                </span>
                            </button>
                        ))}
                    </div>
                ) : null}
            </div>
            {props.error ? (
                <div className="px-1 pt-1 text-xs text-red-600" role="alert">
                    {t('sessions.group.quickCreate.error')}: {props.error}
                </div>
            ) : null}
        </div>
    )
}
