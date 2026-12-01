import {
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
    type ClipboardEvent as ReactClipboardEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type MouseEvent as ReactMouseEvent,
    type ReactNode,
} from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { apiErrorMessage, type ApiClient } from '@/api/client'
import type { MachineDirectoryEntry } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { FolderIcon, PlusIcon } from '@/components/icons'
import {
    getFriendlyFolderName,
    isWindowsPath,
    joinMachinePath,
    resolveUserPathInput,
    sanitizeUserPathInput,
    splitPathForCompletion,
} from '@/utils/path'
import {
    computeBreadcrumbs,
    computeSuggestionRows,
    directoryCacheKey,
    DRIVES_VIEW,
    isAbsoluteMachinePath,
    isPathWithinRoot,
    isWithinWorkspaceRoots,
    normalizeMachinePath,
    type CompletionState,
    type SuggestionRow,
} from './folderBrowserModel'
import { DirectoryListError, machineDirectoryQueryOptions } from './folderBrowserQueries'
import { GitBadge } from './FolderList'

const COMPLETION_DEBOUNCE_MS = 150
const MAX_CRUMBS = 4

export type PathBarProps = {
    api: ApiClient
    machineId: string
    platform?: string
    homeDir: string | null
    workspaceRoots: readonly string[]
    isWindowsMachine: boolean
    drivesViewSupported: boolean
    currentDir: string | null
    entries: readonly MachineDirectoryEntry[]
    listingIsPlaceholder: boolean
    listError: string | null
    recentPaths: readonly string[]
    knownPaths: readonly string[]
    showHidden: boolean
    editing: boolean
    compact: boolean
    coarse: boolean
    disabled: boolean
    onEditingChange: (editing: boolean) => void
    onNavigate: (path: string) => void
}

function SearchGlyph(props: { className?: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <circle cx="11" cy="11" r="6.5" />
            <path d="m20 20-4.2-4.2" />
        </svg>
    )
}

export async function refreshAfterCreate(queryClient: QueryClient, machineId: string, createdPath: string, platform?: string) {
    const createdKey = directoryCacheKey(createdPath, platform)
    const predicate = (query: { queryKey: readonly unknown[] }) => {
        const [scope, owner, pathKey] = query.queryKey
        return scope === 'machine-directory' && owner === machineId && typeof pathKey === 'string'
            && pathKey !== DRIVES_VIEW && pathKey !== createdKey && isPathWithinRoot(createdKey, pathKey, platform)
    }
    await queryClient.cancelQueries({ predicate })
    await queryClient.invalidateQueries({ predicate })
}

export function tailPreservingPath(path: string, maxLength: number): string {
    return path.length <= maxLength ? path : `…${path.slice(path.length - maxLength + 1)}`
}

function useDebounced<T>(value: T, delayMs: number): T {
    const [debounced, setDebounced] = useState(value)
    useEffect(() => {
        const timer = window.setTimeout(() => setDebounced(value), delayMs)
        return () => window.clearTimeout(timer)
    }, [value, delayMs])
    return debounced
}

export function PathBar(props: PathBarProps) {
    return props.editing ? <PathEditor {...props} /> : <Breadcrumbs {...props} />
}

const WIDE_ONLY = '@max-[24rem]:hidden'
const MEDIUM_ONLY = '@max-[14rem]:hidden'

function Breadcrumbs(props: PathBarProps) {
    const { currentDir, workspaceRoots, platform, isWindowsMachine, drivesViewSupported, coarse, disabled, onNavigate, onEditingChange } = props
    const { t } = useTranslation()
    const crumbs = useMemo(() => computeBreadcrumbs(currentDir, workspaceRoots, platform), [currentDir, workspaceRoots, platform])
    const canOpen = (path: string) => isWithinWorkspaceRoots(path, workspaceRoots, platform)
    const navigate = (path: string) => {
        if (!disabled && canOpen(path)) onNavigate(path)
    }
    const countCollapsed = crumbs.length > MAX_CRUMBS
    const visible = countCollapsed ? crumbs.slice(-(MAX_CRUMBS - 1)) : crumbs
    const leading = countCollapsed ? crumbs[0] : null
    const atDrives = currentDir === DRIVES_VIEW
    const showThisPc = isWindowsMachine && workspaceRoots.length === 0 && (atDrives || !countCollapsed)
    const current = visible.at(-1)
    const ancestors = visible.slice(0, -1)
    const parent = ancestors.at(-1)
    const farAncestors = ancestors.slice(0, -1)
    const wideHideable = (showThisPc && !atDrives) || leading !== null || farAncestors.length > 0
    const overflowTier = countCollapsed ? 'flex' : wideHideable ? 'hidden @max-[24rem]:flex' : parent ? 'hidden @max-[14rem]:flex' : null

    const startEditing = (event: ReactMouseEvent) => {
        if (disabled) return
        event.stopPropagation()
        onEditingChange(true)
    }

    const size = coarse ? 'h-11 min-h-11 leading-[2.75rem]' : 'py-0.5'
    const base = `${size} truncate rounded-md px-1.5 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--app-link)]/40`
    const fixedClass = `${base} shrink-0 text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] ${coarse ? 'min-w-11' : ''}`
    const crumbClass = (isCurrent: boolean, interactive = true) => isCurrent
        ? `${base} ${coarse ? 'min-w-11' : 'min-w-[min(100%,4rem)]'} max-w-full shrink basis-auto font-semibold text-[var(--app-fg)]`
        : `${base} ${coarse ? 'min-w-11 max-w-[8rem]' : 'min-w-[1.75rem] max-w-[14rem]'} shrink text-[var(--app-hint)] ${
            interactive ? 'hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]' : ''
        }`
    const renderCrumb = (crumb: { label: string; path: string }, isCurrent: boolean) => canOpen(crumb.path) ? (
        <button
            type="button"
            data-testid="folder-browser-crumb"
            disabled={disabled}
            aria-current={isCurrent ? 'page' : undefined}
            onClick={() => navigate(crumb.path)}
            title={crumb.path}
            className={crumbClass(isCurrent)}
        >
            {crumb.label}
        </button>
    ) : (
        <span aria-current={isCurrent ? 'page' : undefined} title={crumb.path} className={crumbClass(isCurrent, false)}>
            {crumb.label}
        </span>
    )
    const separator = <span aria-hidden="true" className="shrink-0 text-[11px] text-[var(--app-hint)]/70">›</span>
    const group = (key: string, tier: string, fixed: boolean, children: ReactNode) => (
        <span key={key} data-crumb-group="" className={`flex items-center gap-0.5 ${fixed ? 'shrink-0' : 'min-w-0 shrink-[16]'} ${tier}`}>
            {children}
            {separator}
        </span>
    )
    const thisPcButton = (
        <button
            type="button"
            data-testid="folder-browser-crumb"
            disabled={disabled || !drivesViewSupported}
            aria-current={atDrives ? 'page' : undefined}
            onClick={() => {
                if (!disabled) onNavigate(DRIVES_VIEW)
            }}
            className={atDrives ? crumbClass(true) : `${fixedClass} disabled:hover:bg-transparent`}
        >
            {t('newSession.shortcuts.thisPc')}
        </button>
    )

    return (
        <div
            data-testid="folder-browser-pathbar"
            onClick={(event) => {
                if (event.target === event.currentTarget || (event.target as Element).tagName === 'NAV') startEditing(event)
            }}
            className={`@container flex ${coarse ? 'h-12' : 'h-8'} min-w-0 flex-1 cursor-text items-center rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] pl-1 transition-colors hover:border-[var(--app-hint)]/40`}
        >
            <nav
                data-testid="folder-browser-crumbs"
                aria-label={t('newSession.browser.pathInput')}
                className="@container flex min-w-0 flex-[1_1_0%] items-center gap-0.5 overflow-hidden"
            >
                {showThisPc && !atDrives ? group('this-pc', WIDE_ONLY, true, thisPcButton) : null}
                {leading ? group(`leading:${leading.path}`, WIDE_ONLY, false, renderCrumb(leading, false)) : null}
                {overflowTier !== null ? (
                    <span data-crumb-group="" className={`shrink-0 items-center gap-0.5 ${overflowTier}`}>
                        <button
                            type="button"
                            data-testid="folder-browser-crumb-overflow"
                            onClick={startEditing}
                            disabled={disabled}
                            title={currentDir ?? undefined}
                            aria-label={currentDir ?? undefined}
                            className={fixedClass}
                        >
                            ···
                        </button>
                        {separator}
                    </span>
                ) : null}
                {farAncestors.map((crumb) => group(crumb.path, WIDE_ONLY, false, renderCrumb(crumb, false)))}
                {parent ? group(parent.path, MEDIUM_ONLY, false, renderCrumb(parent, false)) : null}
                {atDrives ? thisPcButton : current ? renderCrumb(current, true) : null}
            </nav>
            <button
                type="button"
                data-testid="folder-browser-path-edit"
                onClick={startEditing}
                disabled={disabled}
                aria-label={t('newSession.browser.pathHint')}
                title={`${t('newSession.browser.pathHint')} (/)`}
                className={`flex h-full ${coarse ? 'min-h-11 min-w-11' : 'min-w-8'} shrink-0 items-center justify-end gap-1.5 rounded-r-lg px-2.5 text-xs text-[var(--app-hint)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--app-link)]/40`}
            >
                <SearchGlyph className="h-3.5 w-3.5 shrink-0" />
                <span data-testid="folder-browser-path-hint" className="hidden truncate @min-[30rem]:inline">{t('newSession.browser.pathHint')}</span>
            </button>
        </div>
    )
}

function PathEditor(props: PathBarProps) {
    const {
        api, machineId, platform, homeDir, workspaceRoots, currentDir, entries, listingIsPlaceholder, listError,
        recentPaths, knownPaths, showHidden, compact, coarse, onEditingChange, onNavigate,
    } = props
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const listId = useId()
    const inputRef = useRef<HTMLInputElement>(null)
    const requestRef = useRef(0)
    const [query, setQuery] = useState('')
    const [activeKey, setActiveKey] = useState<string | null>(null)
    const [missingTypedPath, setMissingTypedPath] = useState<string | null>(null)
    const [filePath, setFilePath] = useState<string | null>(null)
    const [pending, setPending] = useState<'verify' | 'create' | null>(null)
    const [actionError, setActionError] = useState<string | null>(null)

    useEffect(() => {
        inputRef.current?.focus()
        const requests = requestRef
        return () => {
            requests.current++
        }
    }, [])

    const inputPath = resolveUserPathInput(query, homeDir)
    const sanitizedQuery = currentDir && currentDir !== DRIVES_VIEW && /[\\/]/.test(inputPath) && !isAbsoluteMachinePath(inputPath)
        ? joinMachinePath(currentDir, inputPath, platform)
        : inputPath
    const invalidMachinePath = Boolean((!homeDir && /^~(?:[\\/]|$)/.test(inputPath))
        || (platform && platform !== 'win32' && /^(?:[a-z]:[\\/]|\\\\)/i.test(inputPath)))
    const absoluteQuery = !invalidMachinePath && isAbsoluteMachinePath(sanitizedQuery)
    const outsideRoots = absoluteQuery && !isWithinWorkspaceRoots(sanitizedQuery, workspaceRoots, platform)

    const completion = invalidMachinePath ? null : splitPathForCompletion(sanitizedQuery)
    const reusesListing = Boolean(completion && currentDir && !listError && !listingIsPlaceholder
        && directoryCacheKey(currentDir, platform) === directoryCacheKey(completion.parentDir, platform))
    const completionParent = completion && !reusesListing && isWithinWorkspaceRoots(completion.parentDir, workspaceRoots, platform)
        ? completion.parentDir
        : null
    const debouncedParent = useDebounced(completionParent, COMPLETION_DEBOUNCE_MS)
    const completionQuery = useQuery({
        ...machineDirectoryQueryOptions(api, machineId, debouncedParent ?? '', showHidden, platform),
        enabled: Boolean(debouncedParent),
    })
    const completionStatus = completionQuery.status
    const completionData = completionQuery.data
    const completionError = completionQuery.error
    const completionState = useMemo<CompletionState>(() => {
        if (!completionParent) return { status: 'idle' }
        if (debouncedParent !== completionParent || completionStatus === 'pending') return { parentDir: completionParent, status: 'loading' }
        if (completionStatus === 'error') return { parentDir: completionParent, status: 'error', error: completionError?.message ?? '' }
        return { parentDir: completionParent, status: 'loaded', entries: completionData ?? [] }
    }, [completionParent, debouncedParent, completionStatus, completionData, completionError])

    const rows = useMemo(() => {
        const suggestions = computeSuggestionRows({
            query,
            machineId,
            currentDir,
            entries,
            dirError: listError,
            listingIsPlaceholder,
            completionState,
            recentPaths,
            knownPaths,
            workspaceRoots,
            homeDir,
            platform,
            showHidden,
            missingTypedPath,
        })
        if (filePath === null) return suggestions
        const fileKey = directoryCacheKey(filePath, platform)
        return suggestions.filter((row) => directoryCacheKey(row.path, platform) !== fileKey)
    }, [query, machineId, currentDir, entries, listingIsPlaceholder, listError, completionState, recentPaths, knownPaths, workspaceRoots,
        homeDir, platform, showHidden, missingTypedPath, filePath])

    const typedPathIsFile = (absoluteQuery && !outsideRoots && rows[0]?.key !== 'typed-path' && sanitizedQuery.length > 0)
        || (filePath !== null && filePath === sanitizedQuery)
    const activeIndex = Math.max(0, rows.findIndex((row) => row.key === activeKey))
    const activeRow = rows[activeIndex]
    const busy = pending !== null

    useEffect(() => {
        if (activeKey) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest' })
    }, [activeKey, activeIndex, listId])

    const resetTyped = (value: string) => {
        setActiveKey(null)
        setMissingTypedPath(null)
        setFilePath(null)
        setActionError(null)
        setQuery(value)
    }

    const go = (path: string) => {
        const normalized = normalizeMachinePath(path, platform)
        if (isWithinWorkspaceRoots(normalized, workspaceRoots, platform)) onNavigate(normalized)
    }

    const runTypedPath = async (path: string, action: 'verify' | 'create') => {
        if (busy) return
        const request = ++requestRef.current
        setPending(action)
        setActionError(null)
        try {
            if (action === 'create') {
                const requested = normalizeMachinePath(path, platform)
                const result = await api.createMachineDirectory(machineId, path)
                if (!result.success) {
                    if (request === requestRef.current) setActionError(result.error)
                    return
                }
                await refreshAfterCreate(queryClient, machineId, requested, platform)
                if (request === requestRef.current) go(requested)
                return
            }
            await queryClient.fetchQuery(machineDirectoryQueryOptions(api, machineId, normalizeMachinePath(path, platform), showHidden, platform))
            if (request === requestRef.current) go(path)
        } catch (error) {
            if (request !== requestRef.current) return
            if (error instanceof DirectoryListError && error.code === 'ENOENT') {
                setMissingTypedPath(path)
                setActiveKey('typed-path')
            } else if (error instanceof DirectoryListError && error.code === 'NOT_DIRECTORY') {
                setFilePath(path)
            } else {
                setActionError(apiErrorMessage(error, t('newSession.createFolderFailed')))
            }
        } finally {
            if (request === requestRef.current) setPending(null)
        }
    }

    const activate = (row: SuggestionRow) => {
        if (row.kind === 'create' || row.kind === 'verify') void runTypedPath(row.path, row.kind)
        else go(row.path)
    }

    const handlePaste = (event: ReactClipboardEvent<HTMLInputElement>) => {
        const pasted = event.clipboardData?.getData('text')
        if (!pasted) return
        const cleaned = sanitizeUserPathInput(pasted)
        if (cleaned === pasted) return
        event.preventDefault()
        const input = event.currentTarget
        const start = input.selectionStart ?? 0
        const end = input.selectionEnd ?? input.value.length
        const replacesAll = input.value.length === 0
            || (start === 0 && end === input.value.length)
            || isAbsoluteMachinePath(cleaned)
        resetTyped(replacesAll ? cleaned : `${input.value.slice(0, start)}${cleaned}${input.value.slice(end)}`)
    }

    const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
        if (event.nativeEvent.isComposing || busy || rows.length === 0) return
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            const step = event.key === 'ArrowDown' ? 1 : -1
            setActiveKey(rows[(activeIndex + step + rows.length) % rows.length]!.key)
            return
        }
        if (event.key === 'Tab' && !event.shiftKey && completion?.prefix !== '') {
            const target = activeRow?.kind === 'select' ? activeRow : rows.find((row) => row.kind === 'select')
            if (!target) return
            event.preventDefault()
            const separator = isWindowsPath(target.path) || platform === 'win32' ? '\\' : '/'
            resetTyped(target.path.endsWith(separator) ? target.path : `${target.path}${separator}`)
            return
        }
        if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && activeRow) {
            event.preventDefault()
            event.stopPropagation()
            activate(activeRow)
        }
    }

    const message = invalidMachinePath ? t('newSession.enterFullMachinePath')
        : outsideRoots ? t('newSession.directoryOutsideWorkspaceRoots')
            : typedPathIsFile ? t('newSession.pathIsFile')
                : null
    const showDropdown = sanitizedQuery.length > 0
    const placeholder = currentDir === DRIVES_VIEW ? t('newSession.shortcuts.thisPc')
        : currentDir ? tailPreservingPath(currentDir, compact ? 28 : 64) : t('newSession.browser.pathHint')

    return (
        <div data-testid="folder-browser-pathbar" className={`relative ${coarse ? 'h-12' : 'h-8'} min-w-0 flex-1`}>
            <div className="flex h-full items-center gap-2 rounded-lg border border-[var(--app-link)]/50 bg-[var(--app-bg)] px-2.5 ring-2 ring-[var(--app-link)]/15">
                <SearchGlyph className="h-3.5 w-3.5 shrink-0 text-[var(--app-hint)]" />
                <input
                    ref={inputRef}
                    type="text"
                    data-testid="folder-browser-path-input"
                    value={query}
                    onChange={(event) => resetTyped(event.target.value)}
                    onPaste={handlePaste}
                    onKeyDown={handleKeyDown}
                    onBlur={() => {
                        requestRef.current++
                        onEditingChange(false)
                    }}
                    readOnly={busy}
                    aria-busy={busy || undefined}
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded={showDropdown && rows.length > 0}
                    aria-controls={rows.length ? listId : undefined}
                    aria-activedescendant={showDropdown && activeRow && activeKey ? `${listId}-${activeIndex}` : undefined}
                    aria-label={t('newSession.browser.pathInput')}
                    placeholder={placeholder}
                    autoCapitalize="none"
                    autoComplete="off"
                    spellCheck={false}
                    className="h-full min-w-0 flex-1 bg-transparent font-mono text-[13px] text-[var(--app-fg)] placeholder:text-[var(--app-hint)]/80 focus:outline-none"
                />
            </div>
            {showDropdown ? (
                <div
                    onMouseDown={(event) => event.preventDefault()}
                    className="absolute left-0 right-0 top-[calc(100%+4px)] z-30 max-h-[min(320px,50dvh)] overflow-y-auto rounded-xl border border-[var(--app-border)] bg-[var(--app-dialog-bg)] p-1 shadow-xl"
                >
                    {message ? (
                        <div className="rounded-lg px-3 py-2 text-xs text-red-600 dark:text-red-400">{message}</div>
                    ) : null}
                    {actionError ? (
                        <div role="alert" className="rounded-lg px-3 py-2 text-xs text-red-600 dark:text-red-400">{actionError}</div>
                    ) : null}
                    {completionState.status === 'loading' || pending === 'verify' ? (
                        <div className="px-3 py-1.5 text-xs text-[var(--app-hint)]">{t('newSession.searchingPaths')}</div>
                    ) : null}
                    {rows.length ? (
                        <div role="listbox" id={listId} aria-label={t('newSession.browser.pathInput')} className="flex flex-col gap-px">
                            {rows.map((row, index) => (
                                <SuggestionOption
                                    coarse={coarse}
                                    key={row.key}
                                    id={`${listId}-${index}`}
                                    row={row}
                                    active={row === activeRow}
                                    busy={busy}
                                    label={row.kind === 'create'
                                        ? t('newSession.browser.createAndOpen', { name: getFriendlyFolderName(row.path) })
                                        : row.kind === 'select' ? row.name : t('newSession.browser.goToPath', { path: row.path })}
                                    sublabel={row.kind === 'create' ? row.path : row.kind === 'select' ? row.parentDisplay : ''}
                                    onHover={() => setActiveKey(row.key)}
                                    onActivate={() => activate(row)}
                                />
                            ))}
                        </div>
                    ) : !message && completionState.status !== 'loading' ? (
                        <div className="px-3 py-3 text-center text-xs text-[var(--app-hint)]">{t('newSession.noMatchingFolders')}</div>
                    ) : null}
                </div>
            ) : null}
        </div>
    )
}

function SuggestionOption(props: {
    coarse: boolean
    id: string
    row: SuggestionRow
    active: boolean
    busy: boolean
    label: string
    sublabel: string
    onHover: () => void
    onActivate: () => void
}) {
    const { row } = props
    const create = row.kind === 'create'
    return (
        <button
            type="button"
            role="option"
            tabIndex={-1}
            id={props.id}
            aria-selected={props.active}
            disabled={props.busy}
            data-testid={create ? 'create-and-use-path-btn' : row.kind === 'select' ? 'folder-suggestion-item' : 'use-typed-path-btn'}
            onMouseEnter={props.onHover}
            onClick={props.onActivate}
            className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors ${props.coarse ? 'min-h-11' : ''} ${
                props.active ? 'bg-[var(--app-subtle-bg)]' : 'hover:bg-[var(--app-subtle-bg)]'
            } ${create ? 'text-[var(--app-link)]' : 'text-[var(--app-fg)]'}`}
        >
            {create
                ? <PlusIcon className="h-4 w-4 shrink-0" />
                : <FolderIcon className="h-4 w-4 shrink-0 text-amber-500" />}
            <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]">{props.label}</span>
                {props.sublabel && props.sublabel !== props.label ? (
                    <span className="block truncate font-mono text-[11px] text-[var(--app-hint)]">{props.sublabel}</span>
                ) : null}
            </span>
            {row.isGitRepo ? <GitBadge /> : null}
        </button>
    )
}
