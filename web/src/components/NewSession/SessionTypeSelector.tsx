import type { RefObject } from 'react'
import type { SessionType } from './types'
import { useTranslation } from '@/lib/use-translation'

export function SessionTypeSelector(props: {
    sessionType: SessionType
    worktreeName: string
    worktreeInputRef: RefObject<HTMLInputElement | null>
    isDisabled: boolean
    onSessionTypeChange: (value: SessionType) => void
    onWorktreeNameChange: (value: string) => void
}) {
    const { t } = useTranslation()

    return (
        <fieldset className="px-3 py-3">
            <legend className="float-left mb-2 w-full text-xs font-medium text-[var(--app-hint)]">
                {t('newSession.type')}
            </legend>
            <div className="grid clear-both grid-cols-2 gap-2">
                {(['simple', 'worktree'] as const).map((type) => (
                    <label key={type} className={`cursor-pointer rounded-lg border px-3 py-2 has-focus-visible:ring-2 has-focus-visible:ring-[var(--app-link)] ${props.sessionType === type
                        ? 'border-blue-500/70 bg-blue-500/10'
                        : 'border-[var(--app-border)]'}`}>
                        <input
                            className="sr-only"
                            type="radio"
                            name="sessionType"
                            value={type}
                            checked={props.sessionType === type}
                            onChange={() => props.onSessionTypeChange(type)}
                            disabled={props.isDisabled}
                        />
                        <span className="block text-sm font-medium">{t(`newSession.type.${type}`)}</span>
                        <span className="block text-xs text-[var(--app-hint)]">{t(`newSession.type.${type}.desc`)}</span>
                    </label>
                ))}
            </div>
            {props.sessionType === 'worktree' && (
                <input
                    ref={props.worktreeInputRef}
                    type="text"
                    aria-label={t('newSession.type.worktree.placeholder')}
                    placeholder={t('newSession.type.worktree.placeholder')}
                    value={props.worktreeName}
                    onChange={(e) => props.onWorktreeNameChange(e.target.value)}
                    disabled={props.isDisabled}
                    className="mt-2 w-full rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[var(--app-link)]"
                />
            )}
        </fieldset>
    )
}
