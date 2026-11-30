import * as Popover from '@radix-ui/react-popover'
import type { ReactNode } from 'react'
import { AgentFlavorIcon } from '@/components/AgentFlavorIcon'
import { useTranslation } from '@/lib/use-translation'

function ChevronDownIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <path d="m6 9 6 6 6-6" />
        </svg>
    )
}

export function AgentModelPopover(props: {
    agent: string
    agentLabel: string
    modelLabel?: string | null
    disabled?: boolean
    children: ReactNode
}) {
    const { t } = useTranslation()

    return (
        <Popover.Root>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    data-testid="agent-model-trigger"
                    disabled={props.disabled}
                    className="inline-flex min-h-9 min-w-0 max-w-full items-center justify-self-start gap-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1.5 text-xs font-medium text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:pointer-events-none disabled:opacity-50 sm:gap-1.5 sm:px-2.5"
                >
                    <AgentFlavorIcon flavor={props.agent} className="h-3.5 w-3.5 shrink-0" />
                    <span className="max-w-[50%] shrink-0 truncate">{props.agentLabel}</span>
                    {props.modelLabel ? (
                        <span className="truncate font-normal text-[var(--app-hint)]">
                            · {props.modelLabel}
                        </span>
                    ) : null}
                    <ChevronDownIcon className="h-3 w-3 shrink-0 text-[var(--app-hint)]" />
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    aria-label={t('newSession.agentAndModel')}
                    side="top"
                    align="start"
                    sideOffset={8}
                    collisionPadding={12}
                    className="z-50 w-[390px] max-w-[calc(100vw-24px)] max-h-[min(75dvh,var(--radix-popover-content-available-height))] overflow-y-auto overscroll-contain rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-xl focus:outline-none"
                >
                    <div className="flex items-baseline justify-between gap-2 border-b border-[var(--app-divider)] px-4 py-3">
                        <span className="text-sm font-semibold text-[var(--app-fg)]">
                            {t('newSession.agentAndModel')}
                        </span>
                        <span className="text-[11px] text-[var(--app-hint)]">
                            {t('newSession.rememberedHint')}
                        </span>
                    </div>
                    <div className="divide-y divide-[var(--app-divider)]">
                        {props.children}
                    </div>
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
