import * as Popover from '@radix-ui/react-popover'
import type { ReactNode } from 'react'
import { useTranslation } from '@/lib/use-translation'

function GearIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
    )
}

const TRIGGER_BASE = 'relative inline-flex shrink-0 items-center border border-[var(--app-border)] bg-[var(--app-bg)] transition-colors duration-150 ease-out hover:bg-[var(--app-subtle-bg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:pointer-events-none disabled:opacity-50'

export function AdvancedSettingsPopover(props: {
    hasIndicator?: boolean
    disabled?: boolean
    triggerLabel?: string
    children: ReactNode
}) {
    const { t } = useTranslation()
    const chip = Boolean(props.triggerLabel)
    const adjust = t('newSession.defaults.adjust')
    const label = !chip
        ? t('newSession.advancedSettings')
        : props.triggerLabel === adjust ? adjust : `${props.triggerLabel} – ${adjust}`
    const indicator = props.hasIndicator ? (
        <span
            data-testid="advanced-settings-indicator"
            className={chip
                ? 'absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-[var(--app-link)] ring-2 ring-[var(--app-bg)]'
                : 'absolute right-1 top-1 h-2 w-2 rounded-full bg-[var(--app-link)]'}
        />
    ) : null

    return (
        <Popover.Root>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    data-testid="advanced-settings-trigger"
                    aria-label={label}
                    title={label}
                    disabled={props.disabled}
                    className={chip
                        ? `${TRIGGER_BASE} h-8 min-w-0 max-w-full gap-1.5 rounded-full px-3 text-xs font-medium text-[var(--app-fg)]`
                        : `${TRIGGER_BASE} h-9 w-9 justify-center rounded-lg text-[var(--app-hint)] hover:text-[var(--app-fg)]`}
                >
                    {chip ? (
                        <>
                            <span className="min-w-0 truncate">{props.triggerLabel}</span>
                            <GearIcon className="h-3 w-3 shrink-0 text-[var(--app-hint)]" />
                        </>
                    ) : (
                        <GearIcon className="h-3.5 w-3.5" />
                    )}
                    {indicator}
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    aria-label={t('newSession.advancedSettings')}
                    side="top"
                    align="start"
                    sideOffset={8}
                    collisionPadding={12}
                    className="z-50 w-[390px] max-w-[calc(100vw-24px)] max-h-[min(75dvh,var(--radix-popover-content-available-height))] overflow-y-auto overscroll-contain rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-xl focus:outline-none"
                >
                    <div className="border-b border-[var(--app-divider)] px-4 py-3">
                        <span className="text-sm font-semibold text-[var(--app-fg)]">
                            {t('newSession.advancedSettings')}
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
