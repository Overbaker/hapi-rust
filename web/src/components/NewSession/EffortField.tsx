import { getAgentConfigDescriptor, type PiThinkingLevelMap } from '@hapi/protocol'
import { useId } from 'react'
import { getPiThinkingLevelOptions } from '@/components/AssistantChat/piThinkingLevelOptions'
import { getCodexComposerReasoningEffortOptions } from '@/components/AssistantChat/codexReasoningEffortOptions'
import { useTranslation } from '@/lib/use-translation'
import { SelectControl } from '@/components/ui/select-control'
import type { AgentType, CodexReasoningEffort, LaunchEffort } from './types'
import { CLAUDE_EFFORT_OPTIONS, CODEX_REASONING_EFFORT_OPTIONS, GROK_EFFORT_OPTIONS } from './types'

const standardEfforts = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])

export type EffortFieldProps = {
    agent: AgentType
    /** Launch-effort state (Claude / Grok / Pi). */
    effort: LaunchEffort
    onEffortChange: (value: string) => void
    /** Reasoning-effort state (Codex / OpenCode). */
    reasoningEffort: CodexReasoningEffort
    onReasoningEffortChange: (value: string) => void
    isDisabled: boolean
    /** Model-dependent launch-effort options (Grok). */
    grokOptions?: Array<{ value: string; label: string }>
    agyOptions?: Array<{ value: string; label: string }>
    /** Launch-effort options the selected Claude model accepts; undefined = every level. */
    claudeOptions?: Array<{ value: string; label: string }>
    /** Model-dependent reasoning-effort options (Codex). */
    codexReasoningOptions?: Array<{ value: string; name?: string }>
    /** Model-dependent variant values from the OpenCode catalog (OpenCode). Array = dynamic list, [] = hide field, null/undefined = static fallback. */
    opencodeVariantOptions?: string[] | null
    /** Selected Pi model — hides effort when the model cannot reason and filters levels via thinkingLevelMap. */
    piSelectedModel?: { reasoning?: boolean; thinkingLevelMap?: PiThinkingLevelMap } | null
}

/**
 * Renders the Effort section of the create-session form from the agent's
 * configuration descriptor (see shared/src/agentConfig.ts).
 *
 * One component serves every flavor with an `effort` field:
 * - Claude: the selected model's launch-effort levels, or every level when unknown.
 * - Grok: model-dependent launch-effort levels.
 * - Pi: model-dependent thinking levels (filtered by the selected model's
 *   thinkingLevelMap; hidden when the model cannot reason).
 * - Codex / OpenCode: model-dependent reasoning-effort levels.
 */
export function EffortField(props: EffortFieldProps) {
    const { t } = useTranslation()
    const groupId = useId()
    const descriptor = getAgentConfigDescriptor(props.agent)
    const field = descriptor.fields.find((candidate) => candidate.id === 'effort')
    if (!field) {
        return null
    }

    const isReasoningEffort = props.agent === 'codex' || props.agent === 'opencode'

    let options: Array<{ value: string; label: string }>
    if (props.agent === 'agy') {
        if (!props.agyOptions?.length) return null
        options = [{ value: 'auto', label: t('newSession.model.default') }, ...props.agyOptions]
    } else if (props.agent === 'grok') {
        options = props.grokOptions ?? GROK_EFFORT_OPTIONS
    } else if (props.agent === 'pi') {
        if (props.piSelectedModel?.reasoning === false) {
            return null
        }
        options = [
            { value: 'auto', label: t('newSession.model.default') },
            ...getPiThinkingLevelOptions(props.effort, props.piSelectedModel?.thinkingLevelMap)
        ]
    } else if (isReasoningEffort) {
        const modelOptions = props.agent === 'codex'
            ? (props.codexReasoningOptions?.length
                ? getCodexComposerReasoningEffortOptions(null, props.agent, props.codexReasoningOptions).map((option) => ({
                    value: option.value ?? 'default',
                    label: option.label
                }))
                : undefined)
            : undefined
        if (props.agent === 'opencode') {
            if (props.opencodeVariantOptions !== undefined && props.opencodeVariantOptions !== null) {
                if (props.opencodeVariantOptions.length === 0) {
                    return null
                }
                options = [
                    { value: 'default', label: t('newSession.model.default') },
                    ...props.opencodeVariantOptions.map((variant) => ({ value: variant, label: variant }))
                ]
            } else {
                options = CODEX_REASONING_EFFORT_OPTIONS.filter((option) => option.value !== 'xhigh')
            }
        } else {
            options = modelOptions ?? CODEX_REASONING_EFFORT_OPTIONS.filter(
                (option) => option.value !== 'max'
            )
        }
    } else {
        options = props.claudeOptions ?? CLAUDE_EFFORT_OPTIONS
    }

    const value = isReasoningEffort ? props.reasoningEffort : props.effort
    const onChange = isReasoningEffort ? props.onReasoningEffortChange : props.onEffortChange
    function displayLabel(option: { value: string; label: string }) {
        if (option.value === 'auto' || option.value === 'default') return t('newSession.model.default')
        // Runners can supply a descriptive name or a custom level for a model.
        if (standardEfforts.has(option.value) && option.label.toLowerCase() === option.value) {
            return t(`newSession.effort.${option.value}`)
        }
        return option.label
    }

    return (
        <fieldset className="min-w-0 px-3 py-3" disabled={props.isDisabled}>
            <legend className="float-left mb-2 w-full text-xs font-medium text-[var(--app-hint)]">
                {t('newSession.effort')}
            </legend>
            {options.length <= 6 ? (
                <div className="flex clear-both flex-wrap gap-0.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] p-1">
                    {options.map(option => (
                        <label key={option.value} className="flex-1 cursor-pointer text-center">
                            <input
                                className="peer sr-only"
                                type="radio"
                                name={groupId}
                                value={option.value}
                                checked={value === option.value}
                                onChange={() => onChange(option.value)}
                            />
                            <span className="block rounded-md px-1.5 py-1.5 text-xs text-[var(--app-hint)] peer-checked:bg-[var(--app-secondary-bg)] peer-checked:font-semibold peer-checked:text-[var(--app-fg)] peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--app-link)]">
                                {displayLabel(option)}
                            </span>
                        </label>
                    ))}
                </div>
            ) : (
                <SelectControl
                    containerClassName="clear-both"
                    aria-label={t('newSession.effort')}
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                    disabled={props.isDisabled}
                    className="py-2 pl-3 text-sm rounded-lg border border-[var(--app-divider)] bg-[var(--app-bg)] text-[var(--app-text)] focus:outline-none focus:ring-2 focus:ring-[var(--app-link)] disabled:opacity-50"
                >
                    {options.map((option) => (
                        <option key={option.value} value={option.value}>
                            {displayLabel(option)}
                        </option>
                    ))}
                </SelectControl>
            )}
        </fieldset>
    )
}
