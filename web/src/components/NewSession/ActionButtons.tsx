import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/Spinner'
import { useTranslation } from '@/lib/use-translation'

export function ActionButtons(props: {
    isPending: boolean
    canCreate: boolean
    isDisabled: boolean
    createLabel?: string
    onCancel?: () => void
    onCreate: () => void
    className?: string
}) {
    const { t } = useTranslation()

    return (
        <div className={props.className ?? 'flex w-full justify-end gap-2 px-3 pt-3 pb-[calc(env(safe-area-inset-bottom)+1rem)]'}>
            {props.onCancel ? (
                <Button
                    variant="secondary"
                    data-testid="cancel"
                    onClick={props.onCancel}
                    disabled={props.isDisabled}
                >
                    {t('button.cancel')}
                </Button>
            ) : null}
            <Button
                data-testid="create"
                onClick={props.onCreate}
                disabled={!props.canCreate}
                aria-busy={props.isPending}
                className="gap-2"
            >
                {props.isPending ? (
                    <>
                        <Spinner size="sm" label={null} className="text-[var(--app-button-text)]" />
                        {t('newSession.creating')}
                    </>
                ) : (
                    (props.createLabel ?? t('newSession.create'))
                )}
            </Button>
        </div>
    )
}
