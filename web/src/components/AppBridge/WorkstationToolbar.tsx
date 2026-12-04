import { useState } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { ChevronRightIcon, ComputerIcon, ComputerPlusIcon } from '@/components/icons'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { useAppBridgeOverviewQuery } from '@/hooks/useAppBridgeQueries'
import { useTranslation } from '@/lib/use-translation'
import { PairedWorkstationDetails } from './PairedWorkstationDetails'
import { WorkstationPairForm } from './WorkstationPairForm'

const buttonClass = 'flex h-9 shrink-0 items-center justify-center rounded-lg text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]'

export function WorkstationToolbar() {
    const { t } = useTranslation()
    const [listOpen, setListOpen] = useState(false)
    const query = useAppBridgeOverviewQuery(listOpen)
    const tokens = query.data?.tokens
    const listTitle = t('settings.apps.workstations.title')
    const pairTitle = t('settings.apps.pair.title')

    return (
        <div className="flex shrink-0 items-center">
            <Popover.Root open={listOpen} onOpenChange={setListOpen}>
                <Popover.Trigger asChild>
                    <button type="button" aria-label={listTitle} title={listTitle} className={`${buttonClass} gap-1 px-1.5`}>
                        <ComputerIcon className="h-4 w-4 shrink-0" />
                        <span className="hidden max-w-24 truncate text-xs @min-[24rem]:inline">
                            {t('settings.apps.workstations.toolbar')}
                        </span>
                        <ChevronRightIcon className="h-3 w-3 shrink-0 rotate-90" />
                    </button>
                </Popover.Trigger>
                <Popover.Portal>
                    <Popover.Content
                        aria-label={listTitle}
                        align="end"
                        sideOffset={6}
                        collisionPadding={8}
                        className="z-50 w-72 max-w-[var(--radix-popover-content-available-width)] overflow-hidden rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-xl"
                    >
                        <div className="border-b border-[var(--app-border)] px-3 py-2 text-xs font-medium text-[var(--app-hint)]">
                            {listTitle}
                        </div>
                        {tokens?.length ? (
                            <ul className="max-h-[min(50vh,var(--radix-popover-content-available-height))] divide-y divide-[var(--app-border)] overflow-y-auto">
                                {tokens.map((token) => (
                                    <li key={token.id} className="px-3 py-2">
                                        <PairedWorkstationDetails token={token} />
                                    </li>
                                ))}
                            </ul>
                        ) : (
                            <div role={query.isError ? 'alert' : 'status'} className="px-3 py-3 text-sm text-[var(--app-hint)]">
                                {query.isError ? t('settings.apps.error') : tokens ? t('settings.apps.workstations.empty') : t('settings.apps.loading')}
                            </div>
                        )}
                    </Popover.Content>
                </Popover.Portal>
            </Popover.Root>

            <Dialog onOpenChange={(open) => { if (open) setListOpen(false) }}>
                <DialogTrigger asChild>
                    <button type="button" aria-label={pairTitle} title={pairTitle} className={`${buttonClass} w-9`}>
                        <ComputerPlusIcon className="h-5 w-5" />
                    </button>
                </DialogTrigger>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>{pairTitle}</DialogTitle>
                        <DialogDescription>{t('settings.apps.pair.description')}</DialogDescription>
                    </DialogHeader>
                    <WorkstationPairForm />
                </DialogContent>
            </Dialog>
        </div>
    )
}
