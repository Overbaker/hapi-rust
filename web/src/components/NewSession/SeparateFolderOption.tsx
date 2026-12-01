import { useLayoutEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import { CloseIcon } from '@/components/icons'
import { useTranslation } from '@/lib/use-translation'
import { getFriendlyFolderName } from '@/utils/path'
import { isWorktreeLocationAllowed, worktreePreview } from './FolderBrowser/folderBrowserModel'

const EASE = 'duration-200 ease-[cubic-bezier(.2,.8,.2,1)] motion-reduce:transition-none'

export function isSeparateFolderAvailable(args: {
    isGitRepo: boolean | null
    agent: string
    targetPath: string
    platform?: string
    workspaceRoots: readonly string[]
}): boolean {
    if (args.isGitRepo !== true || !args.targetPath) return false
    const preview = worktreePreview({ targetPath: args.targetPath, name: '', platform: args.platform, agent: args.agent })
    return preview.kind === 'cursor' || isWorktreeLocationAllowed(preview.worktreesParent, args.workspaceRoots)
}

function BranchOffIcon(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="M6 4v8a4 4 0 0 0 4 4h8" />
            <path d="m14 12 4 4-4 4" />
        </svg>
    )
}

export function SeparateFolderOption(props: {
    visible: boolean
    reserveSpace?: boolean
    expanded: boolean
    targetPath: string
    worktreeName: string
    agent: string
    platform?: string
    workspaceRoots: readonly string[]
    disabled: boolean
    inputRef: RefObject<HTMLInputElement | null>
    onExpand: () => void
    onDismiss: () => void
    onNameChange: (name: string) => void
    onSubmit: () => void
}) {
    const { t } = useTranslation()
    const rootRef = useRef<HTMLDivElement>(null)
    const hintRef = useRef<HTMLButtonElement>(null)
    const wasExpandedRef = useRef(props.expanded)
    useLayoutEffect(() => {
        const collapsed = wasExpandedRef.current && !props.expanded
        wasExpandedRef.current = props.expanded
        if (!collapsed) return
        const active = document.activeElement
        const focusLost = !active || active === document.body || Boolean(rootRef.current?.contains(active))
        if (focusLost) hintRef.current?.focus()
    }, [props.expanded])

    const available = props.visible && Boolean(props.targetPath)
    const lastFolderNameRef = useRef('')
    if (available) lastFolderNameRef.current = getFriendlyFolderName(props.targetPath) || props.targetPath
    const folderName = lastFolderNameRef.current
    const preview = worktreePreview({
        targetPath: props.targetPath,
        name: props.worktreeName,
        platform: props.platform,
        agent: props.agent,
    })
    const expanded = available && props.expanded

    const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
        if (event.key !== 'Enter' || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        event.preventDefault()
        if (!event.repeat) props.onSubmit()
    }

    return (
        <div ref={rootRef} data-testid="separate-folder-slot" className="w-full">
            {expanded || (!available && props.reserveSpace === false) ? null : (
                <div
                    data-testid="separate-folder-hint-slot"
                    className="flex h-8 items-center"
                    inert={!available || undefined}
                    aria-hidden={!available || undefined}
                >
                    <button
                        ref={hintRef}
                        type="button"
                        data-testid={available ? 'separate-folder-hint' : undefined}
                        aria-expanded={false}
                        tabIndex={available ? undefined : -1}
                        disabled={props.disabled}
                        onClick={available ? props.onExpand : undefined}
                        className={`inline-flex h-8 max-w-full items-center gap-2 rounded-lg border border-dashed border-[var(--app-border)] px-3 text-xs text-[var(--app-hint)] transition-[opacity,color,border-color] duration-150 ease-out motion-reduce:transition-none hover:border-[var(--app-link)]/50 hover:text-[var(--app-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:pointer-events-none disabled:opacity-50 ${
                            available ? 'opacity-100' : 'pointer-events-none opacity-0'
                        }`}
                    >
                        <BranchOffIcon className="h-3.5 w-3.5 shrink-0" />
                        <span className="shrink-0">{t('newSession.separateFolder.hint')}</span>
                        <span className="hidden min-w-0 truncate opacity-70 sm:inline">
                            {t('newSession.separateFolder.hintDetail', { name: folderName })}
                        </span>
                    </button>
                </div>
            )}
            {available ? (
                <div data-testid="separate-folder" data-expanded={String(expanded)} className="w-full">
                    <div
                        className={`grid transition-[grid-template-rows,opacity] ${EASE}`}
                        style={{ gridTemplateRows: expanded ? '1fr' : '0fr', opacity: expanded ? 1 : 0 }}
                        inert={!expanded || undefined}
                        aria-hidden={!expanded || undefined}
                    >
                        <div className="min-h-0 overflow-hidden">
                            <div
                                data-testid="separate-folder-panel"
                                role="group"
                                aria-label={t('newSession.separateFolder.title')}
                                className="rounded-xl border border-[var(--app-border)] bg-[var(--app-secondary-bg)] px-4 py-3"
                            >
                                <div className="flex items-center gap-2">
                                    <BranchOffIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)]" />
                                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--app-fg)]">
                                        {t('newSession.separateFolder.title')}
                                    </span>
                                    <button
                                        type="button"
                                        data-testid="separate-folder-dismiss"
                                        disabled={props.disabled}
                                        onClick={props.onDismiss}
                                        className={`-mr-1.5 inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-[var(--app-hint)] transition-colors ${EASE} hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:pointer-events-none disabled:opacity-50`}
                                    >
                                        <CloseIcon className="h-3 w-3" />
                                        <span>{t('newSession.separateFolder.dismiss')}</span>
                                    </button>
                                </div>
                                <label className="mt-2.5 flex items-center gap-3">
                                    <span className="shrink-0 text-xs text-[var(--app-hint)]">{t('newSession.separateFolder.name')}</span>
                                    <input
                                        ref={props.inputRef}
                                        type="text"
                                        data-testid="separate-folder-name"
                                        aria-label={t('newSession.separateFolder.name')}
                                        placeholder={t('newSession.separateFolder.namePlaceholder')}
                                        value={props.worktreeName}
                                        disabled={props.disabled}
                                        spellCheck={false}
                                        autoCapitalize="off"
                                        autoComplete="off"
                                        onChange={(event) => props.onNameChange(event.target.value)}
                                        onKeyDown={handleKeyDown}
                                        className="h-8 min-w-0 flex-1 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 font-mono text-[13px] text-[var(--app-fg)] transition-shadow placeholder:font-sans placeholder:text-[var(--app-hint)] focus:border-[var(--app-link)] focus:outline-none focus:ring-2 focus:ring-[var(--app-link)]/30 disabled:opacity-50 sm:max-w-[320px]"
                                    />
                                </label>
                                <div data-testid="separate-folder-preview" className="mt-2.5 space-y-0.5 text-xs leading-5 text-[var(--app-hint)]">
                                    {preview.kind === 'cursor' ? (
                                        <p>{t('newSession.separateFolder.cursorManaged')}</p>
                                    ) : (
                                        <>
                                            <p className="break-all">
                                                <span>{t('newSession.separateFolder.expectedLocation', { path: preview.path })}</span>
                                                <span aria-hidden="true"> · </span>
                                                <span>{t('newSession.separateFolder.expectedBranch', { branch: preview.branch })}</span>
                                            </p>
                                            <p>
                                                {t('newSession.separateFolder.suffixNote')}{' '}
                                                {t('newSession.separateFolder.unchanged', { name: folderName })}
                                            </p>
                                        </>
                                    )}
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            ) : null}
        </div>
    )
}
