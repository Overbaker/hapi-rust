import { useState, type FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { APP_BRIDGE_APP_LABELS } from '@hapi/protocol/appBridge'
import { ApiError, type AppBridgePairResult } from '@/api/client'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

const CODE_LENGTH = 6
const LABEL_MAX_LENGTH = 80

const inputClass = 'w-full rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2 py-1.5 text-sm text-[var(--app-fg)] outline-none focus:border-[var(--app-link)] disabled:opacity-60'

function pairErrorKey(error: unknown): string {
    if (error instanceof ApiError) {
        if (error.code === 'rate_limited' || error.status === 429) return 'settings.apps.pair.error.rateLimited'
        if (error.code === 'invalid_code' || error.status === 404) return 'settings.apps.pair.error.invalidCode'
    }
    return 'settings.apps.pair.error.generic'
}

export function WorkstationPairForm() {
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
