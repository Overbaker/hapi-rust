import type { CodexLocalSessionSummary } from '@/types/api'
import { LocalSessionImportActions } from './LocalSessionImportActions'
import { useTranslation } from '@/lib/use-translation'

export function CodexImportActions(props: {
    selectedSession: CodexLocalSessionSummary | null
    isLoading: boolean
    isDisabled: boolean
    error: string | null
    onChooseHistory: () => void
    onClear: () => void
}) {
    const { t } = useTranslation()

    return (
        <LocalSessionImportActions
            {...props}
            labels={{
                inlineTitle: t('codexSync.newSessionInline.title'),
                inlineDescription: t('codexSync.newSessionInline.description'),
                inlineClear: t('codexSync.newSessionInline.clear'),
                inlineChoose: t('codexSync.newSessionInline.choose'),
                loading: t('codexSync.confirm.loading')
            }}
        />
    )
}
