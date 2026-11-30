import { useId } from 'react'
import type { AgentType } from './types'
import { MODEL_OPTIONS } from './types'
import { useTranslation } from '@/lib/use-translation'

export function ModelSelector(props: {
    agent: AgentType
    model: string
    label?: string
    options?: Array<{ value: string; label: string; group?: string }>
    isDisabled: boolean
    isLoading?: boolean
    error?: string | null
    onModelChange: (value: string) => void
}) {
    const { t } = useTranslation()
    const id = useId()
    const options: Array<{ value: string; label: string; group?: string }> = props.options ?? MODEL_OPTIONS[props.agent]
    if (options.length === 0) {
        return null
    }

    // Bucket by group without Object.groupBy (Safari < 17.4):
    // the web build has no polyfill for it.
    const groupedOptions = options.reduce<Record<string, typeof options>>((groups, option) => {
        const group = option.group ?? ''
        ;(groups[group] ??= []).push(option)
        return groups
    }, {})

    return (
        <div className="flex flex-col gap-1.5 px-3 py-3">
            <label htmlFor={id} className="text-xs font-medium text-[var(--app-hint)]">
                {props.label ?? t('newSession.model')}
            </label>
            <select
                id={id}
                size={options.length > 1 && options.length <= 7 ? options.length : undefined}
                value={props.model}
                onChange={(e) => props.onModelChange(e.target.value)}
                disabled={props.isDisabled || props.isLoading}
                className="w-full rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] p-1 text-sm text-[var(--app-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:opacity-50 [&>option]:rounded-md [&>option]:px-2 [&>option]:py-1.5"
            >
                {Object.entries(groupedOptions).map(([group, entries]) => {
                    const rows = entries.map((option) => (
                        <option key={option.value} value={option.value}>
                            {option.value === 'auto' && (option.label === 'Auto' || option.label === 'Default')
                                ? t('newSession.model.default')
                                : option.label}
                        </option>
                    ))
                    return group ? <optgroup key={group} label={group}>{rows}</optgroup> : rows
                })}
            </select>
            {props.error ? (
                <div className="text-xs text-red-600">
                    {props.error}
                </div>
            ) : null}
        </div>
    )
}
