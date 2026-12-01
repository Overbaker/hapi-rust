import {
    memo,
    useCallback,
    useEffect,
    useLayoutEffect,
    useId,
    useMemo,
    useRef,
    useState,
    type FormEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type MouseEvent as ReactMouseEvent,
    type PointerEvent as ReactPointerEvent,
    type Ref,
} from 'react'
import { observeElementRect, useVirtualizer, type Virtualizer } from '@tanstack/react-virtual'
import type { MachineDirectoryEntry } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { formatAbsoluteDateTime, formatRelativeTime } from '@/lib/relativeTime'
import { useDelayedFlag } from '@/hooks/useDelayedFlag'
import { Button } from '@/components/ui/button'
import { ChevronRightIcon, CloseIcon, FileIcon, FolderIcon, FolderPlusIcon, GitBranchIcon, PlusIcon } from '@/components/icons'
import { directoryCacheKey, DRIVES_VIEW, entryPath } from './folderBrowserModel'
import type { DirectoryListError } from './folderBrowserQueries'

export const ROW_HEIGHT = 36
export const COARSE_ROW_HEIGHT = 44
export const LARGE_FOLDER_THRESHOLD = 5000
const TYPE_AHEAD_MS = 500
export const OVERSCAN = 8
export const MAX_UNMEASURED_ROWS = 60
const HOVER_PREFETCH_MS = 150
const SKELETON_WIDTHS = [62, 48, 70, 40, 56, 66, 44, 52]

export type NewFolderState = { open: boolean; busy: boolean; error: string | null }

export type FolderListProps = {
    listingIndex: ReturnType<typeof useFolderListingIndex>
    directory: string | null
    platform?: string
    folderName: string
    selectedPath: string | null
    isLoading: boolean
    isPlaceholder: boolean
    error: DirectoryListError | null
    coarsePointer: boolean
    showHeader: boolean
    showNewFolderRow: boolean
    canCreateFolder: boolean
    newFolder: NewFolderState
    disabled: boolean
    listRef?: Ref<HTMLDivElement>
    onSelect: (path: string | null) => void
    onEnter: (path: string) => void
    onBack: () => void
    onPrefetch: (path: string) => void
    onRetry: () => void
    onOpenNewFolder: () => void
    onCancelNewFolder: () => void
    onCreateFolder: (name: string) => void
}

type RowProps = {
    id: string
    index: number
    path: string
    name: string
    kind: MachineDirectoryEntry['type']
    isGitRepo: boolean
    selected: boolean
    start: number
    height: number
    coarse: boolean
    modifiedLabel: string
    modifiedTitle: string | undefined
    openLabel: string
}

const FolderRow = memo(function FolderRow(props: RowProps) {
    const isFolder = props.kind === 'directory'
    return (
        <div
            id={props.id}
            role="option"
            aria-selected={isFolder ? props.selected : undefined}
            aria-disabled={isFolder ? undefined : true}
            data-testid="folder-row"
            data-path={props.path}
            data-kind={props.kind}
            data-index={props.index}
            className="absolute left-0 right-0 top-0 px-1.5"
            style={{ height: props.height, transform: `translateY(${props.start}px)` }}
        >
            <div
                className={`flex h-full items-center gap-2.5 rounded-lg pl-2.5 transition-colors duration-150 ${
                    isFolder ? 'cursor-default' : 'cursor-default text-[var(--app-hint)] opacity-70'
                } ${
                    props.selected
                        ? 'bg-[var(--app-link)]/10 text-[var(--app-fg)] shadow-[inset_2px_0_0_var(--app-link)]'
                        : isFolder ? 'text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]' : ''
                } ${props.coarse ? 'pr-0' : 'pr-1.5'}`}
            >
                {isFolder
                    ? <FolderIcon className="h-4 w-4 shrink-0 text-amber-500" />
                    : <FileIcon className="h-4 w-4 shrink-0" />}
                <span className={`min-w-0 truncate text-sm ${props.selected ? 'font-medium' : ''}`}>{props.name}</span>
                {props.isGitRepo ? <GitBadge /> : null}
                <span
                    className="ml-auto shrink-0 pl-3 text-right text-xs tabular-nums text-[var(--app-hint)]"
                    title={props.modifiedTitle}
                >
                    {props.modifiedLabel}
                </span>
                {isFolder ? (
                    <span
                        data-action="enter"
                        aria-hidden="true"
                        title={props.openLabel}
                        className={`flex h-full shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)] ${
                            props.coarse ? 'w-11' : 'w-6 opacity-60 hover:opacity-100'
                        }`}
                    >
                        <ChevronRightIcon className="h-3.5 w-3.5" />
                    </span>
                ) : (
                    <span aria-hidden="true" className={`shrink-0 ${props.coarse ? 'w-11' : 'w-6'}`} />
                )}
            </div>
        </div>
    )
})

export function GitBadge() {
    return (
        <span className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--app-badge-warning-border)] bg-[var(--app-badge-warning-bg)] px-1 py-px text-[10px] font-medium leading-none text-[var(--app-badge-warning-text)]">
            <GitBranchIcon className="h-2.5 w-2.5" />
            Git
        </span>
    )
}

function IndeterminateBar() {
    const barRef = useRef<HTMLDivElement>(null)
    useEffect(() => {
        const bar = barRef.current
        if (!bar || typeof bar.animate !== 'function') return
        if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
        const animation = bar.animate(
            [{ transform: 'translateX(-100%)' }, { transform: 'translateX(300%)' }],
            { duration: 1100, iterations: Infinity, easing: 'cubic-bezier(.2,.8,.2,1)' }
        )
        return () => animation.cancel()
    }, [])
    return (
        <div data-testid="folder-browser-loading-bar" className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden" aria-hidden="true">
            <div ref={barRef} className="h-full w-1/3 rounded-full bg-[var(--app-link)]/70" />
        </div>
    )
}

function NewFolderRow(props: {
    coarse: boolean
    busy: boolean
    error: string | null
    onSubmit: (name: string) => void
    onCancel: () => void
}) {
    const { t } = useTranslation()
    const [name, setName] = useState('')
    const inputRef = useRef<HTMLInputElement>(null)
    useEffect(() => {
        inputRef.current?.focus()
    }, [])
    const submit = (event: FormEvent) => {
        event.preventDefault()
        if (!props.busy && name.trim()) props.onSubmit(name)
    }
    return (
        <form onSubmit={submit} className="shrink-0 border-b border-[var(--app-divider)] px-3 py-2">
            <div className="flex items-center gap-2">
                <FolderPlusIcon className="h-4 w-4 shrink-0 text-[var(--app-link)]" />
                <input
                    ref={inputRef}
                    type="text"
                    data-testid="new-folder-name-input"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    readOnly={props.busy}
                    aria-invalid={props.error ? true : undefined}
                    autoCapitalize="none"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={t('newSession.newFolderPlaceholder')}
                    aria-label={t('newSession.newFolderPlaceholder')}
                    className={`${props.coarse ? 'h-11' : 'h-8'} min-w-0 flex-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 text-sm text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]/40`}
                />
                <Button
                    type="submit"
                    size="sm"
                    data-testid="create-folder-submit-btn"
                    disabled={props.busy || !name.trim()}
                    className={`min-w-[4.5rem] rounded-lg ${props.coarse ? 'h-11' : ''}`}
                >
                    {props.busy ? t('newSession.creatingFolder') : t('newSession.createFolder')}
                </Button>
                <button
                    type="button"
                    onClick={props.onCancel}
                    disabled={props.busy}
                    aria-label={t('button.cancel')}
                    className={`flex ${props.coarse ? 'h-11 w-11' : 'h-8 w-8'} shrink-0 items-center justify-center rounded-lg text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]/40`}
                >
                    <CloseIcon className="h-3.5 w-3.5" />
                </button>
            </div>
            {props.error ? (
                <div role="alert" className="mt-1.5 pl-6 text-xs text-red-600 dark:text-red-400">{props.error}</div>
            ) : null}
        </form>
    )
}

function errorMessage(error: DirectoryListError, t: (key: string) => string): string {
    switch (error.code) {
        case 'ENOENT': return t('newSession.browser.notFound')
        case 'EACCES': return t('newSession.browser.noPermission')
        case 'OUTSIDE_ROOTS': return t('newSession.directoryOutsideWorkspaceRoots')
        default: return error.message
    }
}


function isTypeAheadKey(event: ReactKeyboardEvent): boolean {
    return event.key.length === 1 && event.key !== '/' && !event.ctrlKey && !event.metaKey && !event.altKey
}

export function useFolderListingIndex(entries: readonly MachineDirectoryEntry[], directory: string | null, platform?: string) {
    return useMemo(() => {
        const folders: MachineDirectoryEntry[] = []
        const others: MachineDirectoryEntry[] = []
        for (const entry of entries) (entry.type === 'directory' ? folders : others).push(entry)
        const items = folders.length && others.length ? [...folders, ...others] : entries
        const paths = directory ? items.map((entry) => entryPath(directory, entry.name, platform)) : []
        const indexByKey = new Map<string, number>()
        for (let index = 0; index < folders.length && index < paths.length; index++) {
            indexByKey.set(directoryCacheKey(paths[index]!, platform), index)
        }
        return { items, folderCount: folders.length, paths, indexByKey }
    }, [directory, entries, platform])
}

export function FolderList(props: FolderListProps) {
    const {
        listingIndex, directory, platform, folderName, selectedPath, isLoading, isPlaceholder, error, coarsePointer,
        showHeader, showNewFolderRow: newFolderRowEnabled, canCreateFolder, newFolder, disabled, listRef,
        onSelect, onEnter, onBack, onPrefetch, onRetry, onOpenNewFolder, onCancelNewFolder, onCreateFolder,
    } = props
    const { t } = useTranslation()
    const idPrefix = useId()
    const scrollRef = useRef<HTMLDivElement | null>(null)
    const pointerTypeRef = useRef<string>('mouse')
    const typeAheadRef = useRef<{ text: string; at: number }>({ text: '', at: 0 })
    const hoverRef = useRef<{ path: string | null; timer: number | undefined }>({ path: null, timer: undefined })
    const rowHeight = coarsePointer ? COARSE_ROW_HEIGHT : ROW_HEIGHT
    const dimmed = useDelayedFlag(isPlaceholder, 120)

    const { items, folderCount, paths, indexByKey } = listingIndex
    const selectedIndex = selectedPath ? indexByKey.get(directoryCacheKey(selectedPath, platform)) ?? -1 : -1
    const optionId = (path: string) => `${idPrefix}-${encodeURIComponent(directoryCacheKey(path, platform))}`

    const [measured, setMeasured] = useState(false)
    const observeMeasurableRect = useCallback((
        instance: Virtualizer<HTMLDivElement, Element>,
        cb: (rect: { width: number; height: number }) => void,
    ) => observeElementRect(instance, (rect) => {
        if (rect.height <= 0) return
        setMeasured(true)
        cb(rect)
    }), [])

    const virtualizer = useVirtualizer({
        count: items.length,
        getScrollElement: () => scrollRef.current,
        estimateSize: () => rowHeight,
        overscan: measured ? OVERSCAN : 0,
        initialRect: { width: 640, height: (MAX_UNMEASURED_ROWS - 1) * rowHeight },
        observeElementRect: observeMeasurableRect,
    })

    useEffect(() => {
        virtualizer.measure()
    }, [rowHeight, virtualizer])

    const scrolledDirRef = useRef<string | null>(directory)
    useEffect(() => {
        const directoryChanged = scrolledDirRef.current !== directory
        scrolledDirRef.current = directory
        if (directoryChanged) virtualizer.scrollToOffset(0)
        if (selectedIndex >= 0) virtualizer.scrollToIndex(selectedIndex, { align: 'auto' })
    }, [directory, selectedIndex, virtualizer])

    useEffect(() => () => window.clearTimeout(hoverRef.current.timer), [])

    const listboxRef = useRef<HTMLDivElement | null>(null)
    const retryRef = useRef<HTMLButtonElement>(null)
    useLayoutEffect(() => {
        if (error && listboxRef.current && document.activeElement === listboxRef.current) retryRef.current?.focus()
    }, [error])

    const setListRef = (node: HTMLDivElement | null) => {
        listboxRef.current = node
        if (typeof listRef === 'function') listRef(node)
        else if (listRef) (listRef as { current: HTMLDivElement | null }).current = node
    }

    const selectIndex = (index: number) => {
        if (folderCount === 0) return
        const clamped = Math.max(0, Math.min(folderCount - 1, index))
        onSelect(paths[clamped]!)
        virtualizer.scrollToIndex(clamped, { align: 'auto' })
    }

    const rowFromEvent = (event: { target: EventTarget }) => {
        const element = (event.target as Element).closest?.('[data-index]') as HTMLElement | null
        if (!element) return null
        const index = Number(element.dataset.index)
        const entry = items[index]
        return entry ? { index, entry, path: paths[index]!, element, target: event.target as Element } : null
    }

    const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.nativeEvent.isComposing || disabled || error) return
        if (event.key === 'Backspace' || event.key === 'ArrowLeft') {
            event.preventDefault()
            onBack()
            return
        }
        if (isPlaceholder) return
        const page = Math.max(1, Math.floor((scrollRef.current?.clientHeight || rowHeight * 10) / rowHeight) - 1)
        switch (event.key) {
            case 'ArrowDown':
                event.preventDefault()
                selectIndex(selectedIndex < 0 ? 0 : selectedIndex + 1)
                return
            case 'ArrowUp':
                event.preventDefault()
                selectIndex(selectedIndex < 0 ? folderCount - 1 : selectedIndex - 1)
                return
            case 'Home':
                event.preventDefault()
                selectIndex(0)
                return
            case 'End':
                event.preventDefault()
                selectIndex(folderCount - 1)
                return
            case 'PageDown':
                event.preventDefault()
                selectIndex(selectedIndex < 0 ? page : selectedIndex + page)
                return
            case 'PageUp':
                event.preventDefault()
                selectIndex(selectedIndex < 0 ? 0 : selectedIndex - page)
                return
            case 'Enter':
            case 'ArrowRight':
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) return
                if (selectedIndex < 0) return
                event.preventDefault()
                onEnter(paths[selectedIndex]!)
                return
        }
        if (!isTypeAheadKey(event) || (event.key === ' ' && !typeAheadRef.current.text)) return
        event.preventDefault()
        const now = Date.now()
        const previous = typeAheadRef.current
        const text = (now - previous.at < TYPE_AHEAD_MS ? previous.text : '') + event.key.toLowerCase()
        typeAheadRef.current = { text, at: now }
        const repeated = text.length > 1 && [...text].every((char) => char === text[0])
        const needle = repeated ? text[0]! : text
        const start = selectedIndex < 0 ? 0 : (text.length === 1 || repeated ? selectedIndex + 1 : selectedIndex)
        for (let offset = 0; offset < folderCount; offset++) {
            const index = (start + offset) % folderCount
            if (items[index]!.name.toLowerCase().startsWith(needle)) {
                selectIndex(index)
                return
            }
        }
    }

    const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        pointerTypeRef.current = event.pointerType || 'mouse'
    }

    const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
        if (disabled || isPlaceholder) return
        if ((event.target as Element).closest?.('[data-list-action]')) return
        const row = rowFromEvent(event)
        if (!row || row.entry.type !== 'directory') {
            onSelect(null)
            return
        }
        const touch = coarsePointer || pointerTypeRef.current === 'touch' || pointerTypeRef.current === 'pen'
        if (row.target.closest('[data-action="enter"]') || directory === DRIVES_VIEW || (touch && row.index === selectedIndex)) {
            onEnter(row.path)
            return
        }
        onSelect(row.path)
    }

    const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
        if (disabled || isPlaceholder || coarsePointer || pointerTypeRef.current === 'touch') return
        const row = rowFromEvent(event)
        if (row?.entry.type === 'directory' && !row.target.closest('[data-action="enter"]') && directory !== DRIVES_VIEW) {
            onEnter(row.path)
        }
    }

    const handleMouseOver = (event: ReactMouseEvent<HTMLDivElement>) => {
        if (pointerTypeRef.current === 'touch' || coarsePointer) return
        const row = rowFromEvent(event)
        const path = row?.entry.type === 'directory' && directory !== DRIVES_VIEW ? row.path : null
        if (path === hoverRef.current.path) return
        window.clearTimeout(hoverRef.current.timer)
        hoverRef.current = {
            path,
            timer: path ? window.setTimeout(() => onPrefetch(path), HOVER_PREFETCH_MS) : undefined,
        }
    }

    const handleMouseLeave = () => {
        window.clearTimeout(hoverRef.current.timer)
        hoverRef.current = { path: null, timer: undefined }
    }

    const showSkeleton = isLoading && items.length === 0 && !error
    const showEmpty = !isLoading && !error && items.length === 0
    const showNewFolderRow = newFolderRowEnabled && canCreateFolder && !newFolder.open && !error && !isLoading && !isPlaceholder
    const virtualItems = virtualizer.getVirtualItems()
    const activeMounted = selectedIndex >= 0 && virtualItems.some((item) => item.index === selectedIndex)
    const openLabelFor = (name: string) => t('newSession.browser.open', { name })

    return (
        <div className="relative flex min-h-0 flex-1 flex-col">
            {dimmed ? <IndeterminateBar /> : null}
            {items.length > LARGE_FOLDER_THRESHOLD && !isPlaceholder ? (
                <div className="shrink-0 border-b border-[var(--app-divider)] px-4 py-1.5 text-xs text-[var(--app-hint)]">
                    {t('newSession.browser.largeFolder', { count: items.length })}
                </div>
            ) : null}
            {showHeader ? (
                <div className="flex h-7 shrink-0 items-center border-b border-[var(--app-divider)] pl-[2.875rem] pr-[2.5rem] text-[11px] font-medium text-[var(--app-hint)]" aria-hidden="true">
                    <span>{t('newSession.browser.columnName')}</span>
                    <span className="ml-auto">{t('newSession.browser.columnModified')}</span>
                </div>
            ) : null}
            {newFolder.open ? (
                <NewFolderRow coarse={coarsePointer} busy={newFolder.busy} error={newFolder.error} onSubmit={onCreateFolder} onCancel={onCancelNewFolder} />
            ) : null}
            <div
                ref={scrollRef}
                data-testid="folder-browser-scroller"
                onPointerDown={handlePointerDown}
                onClick={handleClick}
                onDoubleClick={handleDoubleClick}
                onMouseOver={handleMouseOver}
                onMouseLeave={handleMouseLeave}
                className="relative min-h-0 flex-1 select-none overflow-y-auto overscroll-contain py-1"
            >
                <div
                    ref={setListRef}
                    role="listbox"
                    tabIndex={error ? -1 : 0}
                    inert={error ? true : undefined}
                    data-testid="folder-browser-list"
                    aria-label={t('newSession.browser.listLabel', { name: folderName })}
                    aria-activedescendant={activeMounted ? optionId(paths[selectedIndex]!) : undefined}
                    aria-busy={isLoading || isPlaceholder || undefined}
                    onKeyDown={handleKeyDown}
                    className={`relative w-full rounded-lg outline-none transition-opacity duration-150 focus-visible:shadow-[inset_0_0_0_2px_color-mix(in_srgb,var(--app-link)_35%,transparent)] motion-reduce:transition-none ${dimmed ? 'opacity-60' : ''} ${isPlaceholder ? 'pointer-events-none' : ''}`}
                    style={{ height: Math.max(virtualizer.getTotalSize(), items.length ? 0 : rowHeight) }}
                >
                    {virtualItems.map((item) => {
                        const entry = items[item.index]!
                        const path = paths[item.index] ?? entry.name
                        const modified = typeof entry.modified === 'number' && entry.modified > 0 ? entry.modified : null
                        return (
                            <FolderRow
                                key={item.key}
                                id={optionId(path)}
                                index={item.index}
                                path={path}
                                name={entry.name}
                                kind={entry.type}
                                isGitRepo={entry.isGitRepo === true}
                                selected={item.index === selectedIndex}
                                start={item.start}
                                height={rowHeight}
                                coarse={coarsePointer}
                                modifiedLabel={modified ? formatRelativeTime(modified, t) ?? '—' : '—'}
                                modifiedTitle={modified ? formatAbsoluteDateTime(modified) ?? undefined : undefined}
                                openLabel={entry.type === 'directory' ? openLabelFor(entry.name) : ''}
                            />
                        )
                    })}
                </div>
                {showNewFolderRow ? (
                    <div className="px-1.5" data-list-action="">
                        <button
                            type="button"
                            tabIndex={-1}
                            data-testid="folder-browser-new-folder-row"
                            onClick={onOpenNewFolder}
                            disabled={disabled}
                            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-link)]"
                            style={{ height: rowHeight }}
                        >
                            <PlusIcon className="h-4 w-4 shrink-0" />
                            <span className="truncate">{t('newSession.browser.newFolderIn', { name: folderName })}</span>
                        </button>
                    </div>
                ) : null}
                {showEmpty ? (
                    <div className="pointer-events-none absolute inset-x-0 top-1 flex items-center justify-center px-4 text-sm text-[var(--app-hint)]" style={{ height: rowHeight }}>
                        {t('newSession.browser.empty')}
                    </div>
                ) : null}
            </div>
            {showSkeleton ? (
                <div data-testid="folder-browser-skeleton" className="pointer-events-none absolute inset-x-0 bottom-0 top-0 overflow-hidden bg-[var(--app-bg)] py-1" aria-hidden="true">
                    {SKELETON_WIDTHS.map((width, index) => (
                        <div key={index} className="flex items-center gap-2.5 px-4" style={{ height: rowHeight }}>
                            <span className="h-4 w-4 shrink-0 animate-pulse rounded bg-[var(--app-subtle-bg)] motion-reduce:animate-none" />
                            <span className="h-3 animate-pulse rounded bg-[var(--app-subtle-bg)] motion-reduce:animate-none" style={{ width: `${width}%` }} />
                            <span className="ml-auto h-3 w-12 animate-pulse rounded bg-[var(--app-subtle-bg)] motion-reduce:animate-none" />
                        </div>
                    ))}
                </div>
            ) : null}
            {error ? (
                <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[var(--app-bg)] px-6 text-center">
                    <p className="max-w-md break-words text-sm text-[var(--app-fg)]">{errorMessage(error, t)}</p>
                    <Button ref={retryRef} type="button" size="sm" variant="outline" className={`rounded-lg ${coarsePointer ? 'h-11 px-5' : ''}`} onClick={onRetry} disabled={disabled}>
                        {t('button.retry')}
                    </Button>
                </div>
            ) : null}
        </div>
    )
}
