import {
    useCallback,
    useEffect,
    useEffectEvent,
    useId,
    useMemo,
    useRef,
    useState,
    type ClipboardEvent as ReactClipboardEvent,
    type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import type { ApiClient } from '@/api/client'
import { apiErrorMessage } from '@/api/client'
import type { Machine, MachineDirectoryEntry } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { SelectControl } from '@/components/ui/select-control'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { CheckIcon, CloseIcon, PlusIcon, RefreshIcon } from '@/components/icons'
import { getMachineTitle } from '@/hooks/useMachineLabels'
import {
    getFriendlyFolderName,
    getParentDisplayPath,
    isWindowsPath,
    joinMachinePath,
    machinePathKey,
    resolveUserPathInput,
    parentMachinePath,
    parsePathBreadcrumbs,
    rankPathSuggestions,
    sanitizeUserPathInput,
    splitPathForCompletion,
} from '@/utils/path'

export type FolderPickerModalProps = {
    isOpen: boolean
    api: ApiClient
    machines: Machine[]
    machineId: string | null
    selectedPath: string
    recentPaths: readonly string[]
    knownPaths: readonly string[]
    onMachineChange: (machineId: string) => void
    onConfirm: (path: string, machineId: string | null) => void
    onClose: () => void
    autoFocusSearch?: boolean
}

const SHOW_HIDDEN_STORAGE_KEY = 'hapi:workspaceBrowserShowHidden'
const COMPLETION_DEBOUNCE_MS = 150

function readShowHidden(): boolean {
    try {
        return localStorage.getItem(SHOW_HIDDEN_STORAGE_KEY) === '1'
    } catch {
        return false
    }
}

function machineOptionLabel(machine: Machine): string {
    const platform = machine.metadata?.platform
    const os = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform === 'linux' ? 'Linux' : platform
    return os ? `${getMachineTitle(machine)} · ${os}` : getMachineTitle(machine)
}

function isPathWithinRoot(candidate: string, root: string): boolean {
    const c = machinePathKey(candidate)
    const r = machinePathKey(root)
    if (!c || !r) return false
    return c === r || c.startsWith(r.endsWith('/') ? r : `${r}/`)
}

function isAbsoluteMachinePath(path: string): boolean {
    return /^(\/|~([\\/]|$)|[A-Za-z]:([\\/]|$)|\\\\)/.test(path.trim())
}

function deriveDriveShortcutsFromPaths(paths: ReadonlyArray<string | undefined | null>): Array<{ label: string; path: string }> {
    const seen = new Set<string>()
    const drives: Array<{ label: string; path: string }> = []
    for (const candidate of paths) {
        if (!candidate) continue
        const match = /^([A-Za-z]):/.exec(candidate.trim())
        if (!match) continue
        const letter = match[1]!.toUpperCase()
        if (seen.has(letter)) continue
        seen.add(letter)
        drives.push({ label: `${letter}:`, path: `${letter}:\\` })
    }
    drives.sort((a, b) => a.label.localeCompare(b.label))
    return drives
}

function FolderIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path fill="currentColor" d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
    )
}

function SearchIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>
    )
}

function ArrowUpIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <line x1="12" y1="19" x2="12" y2="5" />
            <polyline points="5 12 12 5 19 12" />
        </svg>
    )
}

function ChevronRightIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <polyline points="9 18 15 12 9 6" />
        </svg>
    )
}

type SuggestionRow = {
    key: string
    kind: 'create' | 'verify' | 'use' | 'select'
    path: string
    label: string
    sublabel: string
    isGitRepo?: boolean
}

type CompletionState =
    | { status: 'idle' }
    | { parentDir: string; status: 'loading' }
    | { parentDir: string; status: 'loaded'; entries: MachineDirectoryEntry[] }
    | { parentDir: string; status: 'error'; error: string }

export function FolderPickerModal(props: FolderPickerModalProps) {
    return props.isOpen ? <OpenFolderPicker key={props.machineId} {...props} /> : null
}

function OpenFolderPicker(props: FolderPickerModalProps) {
    const {
        api,
        machines,
        machineId,
        selectedPath,
        recentPaths,
        knownPaths,
        onMachineChange,
        onConfirm,
        onClose,
        autoFocusSearch = true,
    } = props

    const { t } = useTranslation()
    const suggestionListId = useId()
    const openerRef = useRef<HTMLElement | null>(null)
    const headerRef = useRef<HTMLHeadingElement>(null)
    const createReqIdRef = useRef(0)
    const searchInputRef = useRef<HTMLInputElement>(null)
    const newFolderInputRef = useRef<HTMLInputElement>(null)
    const browseReqIdRef = useRef(0)
    const completionReqIdRef = useRef(0)

    const [query, setQuery] = useState('')
    const [activeKey, setActiveKey] = useState<string | null>(null)
    const [viewMode, setViewMode] = useState<'browse' | 'recent'>('browse')
    const [currentDir, setCurrentDir] = useState<string | null>(null)
    const [draftSelectedPath, setDraftSelectedPath] = useState('')
    const [entries, setEntries] = useState<MachineDirectoryEntry[]>([])
    const [isLoadingDir, setIsLoadingDir] = useState(false)
    const [dirError, setDirError] = useState<string | null>(null)
    const [showHidden, setShowHidden] = useState<boolean>(readShowHidden)
    const [drives, setDrives] = useState<Array<{ label: string; path: string }>>([])
    const [drivesEndpointSupported, setDrivesEndpointSupported] = useState(false)

    const [completionState, setCompletionState] = useState<CompletionState>({ status: 'idle' })

    const [isCreatingInline, setIsCreatingInline] = useState(false)
    const [newFolderName, setNewFolderName] = useState('')
    const [pendingAction, setPendingAction] = useState<'create' | 'verify' | null>(null)
    const busy = pendingAction !== null
    const [createError, setCreateError] = useState<string | null>(null)
    const [missingTypedPath, setMissingTypedPath] = useState<string | null>(null)

    const selectedMachine = useMemo(
        () => (machineId ? machines.find((m) => m.id === machineId) ?? null : null),
        [machineId, machines]
    )
    const platform = selectedMachine?.metadata?.platform
    const workspaceRoots = useMemo(
        () => selectedMachine?.metadata?.workspaceRoots ?? [],
        [selectedMachine?.metadata?.workspaceRoots]
    )
    const homeDir = selectedMachine?.metadata?.homeDir?.trim() || null
    const isWindowsMachine = useMemo(() => (
        platform ? platform === 'win32' : Boolean(homeDir && isWindowsPath(homeDir))
        || Boolean(selectedPath && isWindowsPath(selectedPath))
        || recentPaths.some(isWindowsPath)
        || workspaceRoots.some(isWindowsPath)
    ), [homeDir, platform, recentPaths, selectedPath, workspaceRoots])

    const allKnownPaths = useMemo(() => {
        const seen = new Set<string>()
        const merged: string[] = []
        for (const p of [...recentPaths, ...knownPaths]) {
            const key = machinePathKey(p)
            if (!key || seen.has(key)) continue
            if (!showHidden && /(?:^|[\\/])\.[^./\\]/.test(p)) continue
            if (workspaceRoots.length > 0 && !workspaceRoots.some((root) => isPathWithinRoot(p, root))) {
                continue
            }
            seen.add(key)
            merged.push(p)
        }
        return merged
    }, [knownPaths, recentPaths, showHidden, workspaceRoots])

    const inputPath = resolveUserPathInput(query, homeDir)
    const sanitizedQuery = currentDir && currentDir !== '__drives__' && /[\\/]/.test(inputPath) && !isAbsoluteMachinePath(inputPath)
        ? joinMachinePath(currentDir, inputPath, platform)
        : inputPath
    const invalidMachinePath = (!homeDir && /^~(?:[\\/]|$)/.test(inputPath))
        || (platform && platform !== 'win32' && /^(?:[a-z]:[\\/]|\\\\)/i.test(inputPath))
    const absoluteQuery = !invalidMachinePath && isAbsoluteMachinePath(sanitizedQuery)
    const completion = useMemo(() => invalidMachinePath ? null : splitPathForCompletion(sanitizedQuery),
        [invalidMachinePath, sanitizedQuery])

    const loadDirectory = useCallback(async (
        targetPath: string,
        options?: { includeHiddenOverride?: boolean; fallbackPaths?: string[]; syncDraft?: boolean }
    ) => {
        if (!machineId) return
        const reqId = ++browseReqIdRef.current
        setIsLoadingDir(true)
        setDirError(null)
        const includeHidden = options?.includeHiddenOverride ?? showHidden

        const candidates = [targetPath, ...(options?.fallbackPaths ?? [])]
        let lastError: string | null = null

        for (const candidate of candidates) {
            try {
                const result = await api.listMachineDirectory(machineId, candidate, { includeHidden })
                if (reqId !== browseReqIdRef.current) return
                if (result.success && result.entries) {
                    setEntries(result.entries)
                    setCurrentDir(candidate)
                    setDirError(null)
                    if (options?.syncDraft) {
                        setDraftSelectedPath(candidate === '__drives__' ? '' : candidate)
                    }
                    setIsLoadingDir(false)
                    return
                }
                lastError = result.error ?? t('files.directories.error.listFailed')
            } catch (e) {
                if (reqId !== browseReqIdRef.current) return
                lastError = apiErrorMessage(e, t('files.directories.error.listFailed'))
            }
        }

        if (reqId !== browseReqIdRef.current) return
        setEntries([])
        setDirError(lastError)
        setIsLoadingDir(false)
    }, [api, machineId, showHidden, t])

    const browseTo = useCallback((path: string) => {
        setQuery('')
        setViewMode('browse')
        setIsCreatingInline(false)
        setNewFolderName('')
        setCreateError(null)
        void loadDirectory(path, { syncDraft: true })
    }, [loadDirectory])

    const openInitialDirectory = useEffectEvent(() => {
        if (!machineId) return
        const startCandidates: string[] = []
        if (selectedPath.trim()) {
            const clean = resolveUserPathInput(selectedPath, homeDir)
            const allowed = workspaceRoots.length === 0 || workspaceRoots.some((root) => isPathWithinRoot(clean, root))
            if (allowed) {
                startCandidates.push(clean)
                const parent = parentMachinePath(clean)
                if (parent && (workspaceRoots.length === 0 || workspaceRoots.some((root) => isPathWithinRoot(parent, root)))) {
                    startCandidates.push(parent)
                }
            }
        }
        if (workspaceRoots.length > 0) {
            for (const root of workspaceRoots) {
                if (!startCandidates.includes(root)) startCandidates.push(root)
            }
        } else {
            if (homeDir && !startCandidates.includes(homeDir)) startCandidates.push(homeDir)
            if (recentPaths[0] && !startCandidates.includes(recentPaths[0])) startCandidates.push(recentPaths[0])
            const rootFallback = isWindowsMachine ? '__drives__' : '/'
            if (!startCandidates.includes(rootFallback)) startCandidates.push(rootFallback)
            if (isWindowsMachine && !startCandidates.includes('C:\\')) startCandidates.push('C:\\')
        }

        const [first, ...rest] = startCandidates
        if (first) {
            void loadDirectory(first, { fallbackPaths: rest, syncDraft: true })
        }
    })

    useEffect(() => {
        openInitialDirectory()
        return () => {
            browseReqIdRef.current++
            createReqIdRef.current++
        }
    }, [])

    useEffect(() => {
        if (!isCreatingInline) return
        newFolderInputRef.current?.focus()
    }, [isCreatingInline])

    // Fetch Windows drives via '__drives__' (falling back cleanly to derived drive letters on older runners).
    useEffect(() => {
        if (!machineId || !isWindowsMachine || workspaceRoots.length > 0) {
            setDrives([])
            setDrivesEndpointSupported(false)
            return
        }
        let cancelled = false
        const fallbackDrives = deriveDriveShortcutsFromPaths([
            homeDir,
            selectedPath,
            ...recentPaths,
            ...knownPaths,
        ])
        setDrives(fallbackDrives)

        void api.listMachineDirectory(machineId, '__drives__')
            .then((result) => {
                if (cancelled) return
                if (result.success && result.entries && result.entries.length > 0) {
                    const parsed: Array<{ label: string; path: string }> = []
                    const seen = new Set<string>()
                    for (const entry of result.entries) {
                        const normalized = sanitizeUserPathInput(entry.name)
                        const match = /^([A-Za-z]:)/.exec(normalized)
                        if (!match) continue
                        const label = match[1]!.toUpperCase()
                        if (seen.has(label)) continue
                        seen.add(label)
                        parsed.push({ label, path: `${label}\\` })
                    }
                    if (parsed.length > 0) {
                        setDrives(parsed)
                        setDrivesEndpointSupported(true)
                        return
                    }
                }
                setDrivesEndpointSupported(false)
            })
            .catch(() => {
                if (cancelled) return
                setDrivesEndpointSupported(false)
            })

        return () => {
            cancelled = true
        }
    }, [api, homeDir, isWindowsMachine, knownPaths, machineId, recentPaths, selectedPath, workspaceRoots.length])

    const listErrorMessage = t('files.directories.error.listFailed')
    const canReuseListing = Boolean(completion && currentDir && !dirError &&
        machinePathKey(currentDir) === machinePathKey(completion.parentDir))
    const completionParent = canReuseListing ? undefined : completion?.parentDir
    useEffect(() => {
        if (!machineId || !completionParent || (
            workspaceRoots.length && !workspaceRoots.some((root) => isPathWithinRoot(completionParent, root))
        )) {
            setCompletionState({ status: 'idle' })
            return
        }
        const reqId = ++completionReqIdRef.current
        setCompletionState({ parentDir: completionParent, status: 'loading' })
        const timer = window.setTimeout(async () => {
            try {
                const result = await api.listMachineDirectory(machineId, completionParent, { includeHidden: showHidden })
                if (reqId !== completionReqIdRef.current) return
                setCompletionState(result.success && result.entries
                    ? { parentDir: completionParent, status: 'loaded', entries: result.entries }
                    : { parentDir: completionParent, status: 'error', error: result.error ?? listErrorMessage })
            } catch (error) {
                if (reqId !== completionReqIdRef.current) return
                setCompletionState({ parentDir: completionParent, status: 'error', error: apiErrorMessage(error, listErrorMessage) })
            }
        }, COMPLETION_DEBOUNCE_MS)
        return () => {
            window.clearTimeout(timer)
            completionReqIdRef.current++
        }
    }, [api, completionParent, listErrorMessage, machineId, showHidden, workspaceRoots])

    const createDirectoryOnMachine = useCallback(async (targetPath: string) => {
        if (!machineId) return null
        try {
            const result = await api.createMachineDirectory(machineId, targetPath)
            if (result.success) return result.path
            setCreateError(result.error)
        } catch (error) {
            setCreateError(apiErrorMessage(error, t('newSession.createFolderFailed')))
        }
        return null
    }, [api, machineId, t])

    const handleTypedPath = useCallback(async (targetPath: string, action: 'create' | 'verify') => {
        if (busy || !machineId) return
        const reqId = ++createReqIdRef.current
        setPendingAction(action)
        setCreateError(null)
        try {
            if (action === 'create') {
                const path = await createDirectoryOnMachine(targetPath)
                if (path && reqId === createReqIdRef.current) onConfirm(path, machineId)
                return
            }
            const result = await api.listMachineDirectory(machineId, targetPath, { includeHidden: false })
            if (reqId !== createReqIdRef.current) return
            if (result.success) {
                onConfirm(targetPath, machineId)
            } else if (/ENOENT|no such file/i.test(result.error ?? '')) {
                setMissingTypedPath(targetPath)
                setActiveKey('typed-path')
            } else {
                setCreateError(result.error ?? listErrorMessage)
            }
        } catch (error) {
            if (reqId === createReqIdRef.current) setCreateError(apiErrorMessage(error, listErrorMessage))
        } finally {
            if (reqId === createReqIdRef.current) setPendingAction(null)
        }
    }, [api, createDirectoryOnMachine, busy, listErrorMessage, machineId, onConfirm])

    const handleCreateInlineFolder = useCallback(async () => {
        if (!currentDir || currentDir === '__drives__' || busy) return
        const trimmedName = newFolderName.trim()
        if (!trimmedName || /[\\/]/.test(trimmedName) || trimmedName === '.' || trimmedName === '..') {
            setCreateError(t('newSession.createFolderFailed'))
            return
        }
        const targetPath = joinMachinePath(currentDir, trimmedName, platform)
        const reqId = ++createReqIdRef.current
        setPendingAction('create')
        setCreateError(null)
        try {
            const path = await createDirectoryOnMachine(targetPath)
            if (!path || reqId !== createReqIdRef.current) return
            setDraftSelectedPath(path)
            setNewFolderName('')
            setIsCreatingInline(false)
            await loadDirectory(currentDir)
        } finally {
            if (reqId === createReqIdRef.current) setPendingAction(null)
        }
    }, [createDirectoryOnMachine, currentDir, busy, loadDirectory, newFolderName, platform, t])

    const browseDirectories = useMemo(
        () => entries.filter((entry) => entry.type === 'directory'),
        [entries]
    )

    const isTypedPathOutsideRoots = absoluteQuery && workspaceRoots.length > 0
        && !workspaceRoots.some((root) => isPathWithinRoot(sanitizedQuery, root))
    const completionListing = canReuseListing ? entries
        : completionState.status === 'loaded' && completionState.parentDir === completion?.parentDir
            ? completionState.entries
            : null
    const typedKey = machinePathKey(sanitizedQuery)
    const entryMatchesPath = (parent: string, entry: MachineDirectoryEntry) =>
        machinePathKey(joinMachinePath(parent, entry.name, platform)) === typedKey
    const exactEntry = absoluteQuery && (
        (completion && completionListing?.find((entry) => entryMatchesPath(completion.parentDir, entry)))
        || (currentDir && entries.find((entry) => entryMatchesPath(currentDir, entry)))
    )
    const typedPathIsFile = Boolean(exactEntry && exactEntry.type !== 'directory')
    const suggestionRows = useMemo<SuggestionRow[]>(() => {
        if (!sanitizedQuery || !machineId || invalidMachinePath) return []
        const rows: SuggestionRow[] = []
        if (absoluteQuery && !isTypedPathOutsideRoots && !typedPathIsFile) {
            const listed = (exactEntry && exactEntry.type === 'directory')
                || (completion?.prefix === '' && completionListing !== null)
                || (currentDir && typedKey === machinePathKey(currentDir))
            const missingParent = completionState.status === 'error'
                && completionState.parentDir === completion?.parentDir
                && /ENOENT|no such file/i.test(completionState.error)
            const missing = missingTypedPath === sanitizedQuery || missingParent
                || (completionListing && (showHidden || !completion?.prefix.startsWith('.')))
            const kind = listed ? 'use' : missing ? 'create' : 'verify'
            rows.push({
                key: 'typed-path',
                kind,
                path: sanitizedQuery,
                label: kind === 'create'
                    ? t('newSession.createAndUsePath', { name: getFriendlyFolderName(sanitizedQuery) })
                    : t('newSession.useTypedPath', { path: sanitizedQuery }),
                sublabel: kind === 'create' ? sanitizedQuery : '',
            })
        }

        const base = completion ? completion.parentDir : currentDir
        const listing = completion ? completionListing ?? [] : browseDirectories
        const gitFolders = new Set<string>()
        const candidates = [...allKnownPaths]
        if (base && base !== '__drives__') {
            for (const entry of listing) {
                if (entry.type !== 'directory') continue
                const path = joinMachinePath(base, entry.name, platform)
                candidates.push(path)
                if (entry.isGitRepo) gitFolders.add(machinePathKey(path))
            }
        }
        const matches = rankPathSuggestions(sanitizedQuery, candidates)
        for (const path of matches) {
            const key = machinePathKey(path)
            if (absoluteQuery && key === typedKey) continue
            if (workspaceRoots.length && !workspaceRoots.some((root) => isPathWithinRoot(path, root))) continue
            rows.push({
                key,
                kind: 'select',
                path,
                label: getFriendlyFolderName(path),
                sublabel: getParentDisplayPath(path) || path,
                isGitRepo: gitFolders.has(key),
            })
            if (rows.length === 12) break
        }
        return rows
    }, [absoluteQuery, allKnownPaths, browseDirectories, completion, completionListing, completionState, currentDir,
        exactEntry, invalidMachinePath, isTypedPathOutsideRoots, machineId, missingTypedPath, platform, sanitizedQuery, showHidden,
        t, typedKey, typedPathIsFile, workspaceRoots])

    const activeIndex = Math.max(0, suggestionRows.findIndex((row) => row.key === activeKey))
    const activeRow = suggestionRows[activeIndex]
    useEffect(() => {
        if (activeKey) document.getElementById(suggestionListId + '-' + activeIndex)?.scrollIntoView?.({ block: 'nearest' })
    }, [activeKey, activeIndex, suggestionListId])

    const activateSuggestion = useCallback((row: SuggestionRow) => {
        if (row.kind === 'create' || row.kind === 'verify') {
            void handleTypedPath(row.path, row.kind)
        } else {
            onConfirm(row.path, machineId)
        }
    }, [handleTypedPath, machineId, onConfirm])

    const handleSearchPaste = useCallback((event: ReactClipboardEvent<HTMLInputElement>) => {
        const pasted = event.clipboardData?.getData('text')
        if (!pasted) return
        const cleaned = sanitizeUserPathInput(pasted)
        if (cleaned !== pasted) {
            event.preventDefault()
            const input = event.currentTarget
            const start = input.selectionStart ?? 0
            const end = input.selectionEnd ?? input.value.length
            const replacesAll = input.value.length === 0
                || (start === 0 && end === input.value.length)
                || isAbsoluteMachinePath(cleaned)
            const nextValue = replacesAll
                ? cleaned
                : `${input.value.slice(0, start)}${cleaned}${input.value.slice(end)}`
            setActiveKey(null)
            setMissingTypedPath(null)
            setQuery(nextValue)
            setCreateError(null)
        }
    }, [])

    const handleSearchKeyDown = useCallback((event: ReactKeyboardEvent<HTMLInputElement>) => {
        if (event.nativeEvent.isComposing || suggestionRows.length === 0 || busy) return

        if (event.key === 'ArrowDown') {
            event.preventDefault()
            setActiveKey(suggestionRows[(activeIndex + 1) % suggestionRows.length]!.key)
            return
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault()
            setActiveKey(suggestionRows[(activeIndex - 1 + suggestionRows.length) % suggestionRows.length]!.key)
            return
        }
        if (event.key === 'Tab' && !event.shiftKey && completion?.prefix !== '') {
            const targetRow = activeRow?.kind === 'select'
                ? activeRow
                : suggestionRows.find((row) => row.kind === 'select')
            if (targetRow) {
                event.preventDefault()
                const sep = isWindowsPath(targetRow.path) || platform === 'win32' ? '\\' : '/'
                const filled = targetRow.path.endsWith(sep) ? targetRow.path : `${targetRow.path}${sep}`
                setActiveKey(null)
                setMissingTypedPath(null)
                setQuery(filled)
            }
            return
        }
        if (event.key === 'Enter' && activeRow) {
            event.preventDefault()
            activateSuggestion(activeRow)
        }
    }, [activateSuggestion, activeIndex, activeRow, completion?.prefix, busy, platform, suggestionRows])

    const activeWorkspaceRoot = useMemo(() => {
        if (workspaceRoots.length === 0 || !currentDir) return null
        return workspaceRoots.find((root) => isPathWithinRoot(currentDir, root)) ?? null
    }, [currentDir, workspaceRoots])

    const breadcrumbs = useMemo(() => {
        if (!currentDir || currentDir === '__drives__') return []
        const allCrumbs = parsePathBreadcrumbs(currentDir)
        if (!activeWorkspaceRoot) return allCrumbs
        const rootNorm = machinePathKey(activeWorkspaceRoot)
        const startIdx = allCrumbs.findIndex((crumb) => machinePathKey(crumb.path) === rootNorm)
        return startIdx >= 0 ? allCrumbs.slice(startIdx) : allCrumbs
    }, [activeWorkspaceRoot, currentDir])

    const canGoUp = useMemo(() => {
        if (!currentDir || currentDir === '__drives__') return false
        const parent = parentMachinePath(currentDir)
        if (!parent) {
            return Boolean(isWindowsMachine && workspaceRoots.length === 0 && drivesEndpointSupported)
        }
        if (activeWorkspaceRoot) {
            return isPathWithinRoot(parent, activeWorkspaceRoot)
        }
        return true
    }, [activeWorkspaceRoot, currentDir, drivesEndpointSupported, isWindowsMachine, workspaceRoots.length])

    const handleGoUp = useCallback(() => {
        if (!currentDir || !canGoUp) return
        const parent = parentMachinePath(currentDir)
        if (!parent) {
            if (isWindowsMachine && workspaceRoots.length === 0 && drivesEndpointSupported) {
                browseTo('__drives__')
            }
            return
        }
        browseTo(parent)
    }, [browseTo, canGoUp, currentDir, drivesEndpointSupported, isWindowsMachine, workspaceRoots.length])

    const handleToggleHidden = useCallback(() => {
        const next = !showHidden
        setShowHidden(next)
        try {
            localStorage.setItem(SHOW_HIDDEN_STORAGE_KEY, next ? '1' : '0')
        } catch {
            // Ignore storage errors
        }
        if (currentDir && currentDir !== '__drives__') {
            void loadDirectory(currentDir, { includeHiddenOverride: next })
        }
    }, [currentDir, loadDirectory, showHidden])

    const effectiveSelectedPath = useMemo(() => {
        if (sanitizedQuery) return activeRow?.path ?? ''
        if (draftSelectedPath.trim()) return sanitizeUserPathInput(draftSelectedPath)
        if (currentDir && currentDir !== '__drives__') return currentDir
        return ''
    }, [activeRow, currentDir, draftSelectedPath, sanitizedQuery])

    const isEffectivePathOutsideRoots = useMemo(() => {
        if (!effectiveSelectedPath || workspaceRoots.length === 0) return false
        return !workspaceRoots.some((root) => isPathWithinRoot(effectiveSelectedPath, root))
    }, [effectiveSelectedPath, workspaceRoots])

    const canConfirm = Boolean(
        machineId
        && effectiveSelectedPath
        && !isEffectivePathOutsideRoots
        && !busy
        && !isCreatingInline
        && (sanitizedQuery || viewMode === 'recent' || (!isLoadingDir && !dirError))
    )

    const showHomeShortcut = Boolean(
        homeDir
        && (workspaceRoots.length === 0 || workspaceRoots.some((root) => isPathWithinRoot(homeDir, root)))
    )

    const showSuggestions = sanitizedQuery.length > 0
    const invalidPathMessage = invalidMachinePath ? t('newSession.enterFullMachinePath')
        : isTypedPathOutsideRoots ? t('newSession.directoryOutsideWorkspaceRoots')
        : typedPathIsFile ? t('newSession.pathIsFile')
        : null

    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
            <DialogContent
                aria-describedby={undefined}
                aria-busy={busy}
                className="flex h-[min(660px,calc(100dvh-24px))] max-w-[660px] flex-col overflow-hidden rounded-2xl border border-[var(--app-border)] p-0 sm:h-[min(580px,calc(100dvh-24px))]"
                onOpenAutoFocus={(event) => {
                    event.preventDefault()
                    if (document.activeElement instanceof HTMLElement) openerRef.current = document.activeElement
                    if (autoFocusSearch) searchInputRef.current?.focus()
                    else headerRef.current?.focus()
                }}
                onCloseAutoFocus={(event) => {
                    if (openerRef.current?.isConnected && !document.querySelector('[role="dialog"]')) {
                        event.preventDefault()
                        openerRef.current.focus()
                    }
                }}
                onEscapeKeyDown={(event) => {
                    if (isCreatingInline) {
                        event.preventDefault()
                        if (busy) return
                        setIsCreatingInline(false)
                        setNewFolderName('')
                        setCreateError(null)
                    }
                }}
            >
                <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--app-divider)] bg-[var(--app-subtle-bg)] px-4 py-3 pr-12">
                    <DialogTitle tabIndex={-1} ref={headerRef} className="text-sm font-semibold text-[var(--app-fg)] outline-none">
                        {t('newSession.selectFolder')}
                    </DialogTitle>

                    <div className="ml-auto flex min-w-0 max-w-full items-center gap-2 sm:max-w-[55%]">
                        {machines.length > 1 ? (
                            <SelectControl
                                aria-label={t('newSession.machine')}
                                value={machineId ?? ''}
                                onChange={(e) => onMachineChange(e.target.value)}
                                className="truncate rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] py-1 pl-2 text-xs text-[var(--app-fg)]"
                            >
                                {machines.map((machine) => (
                                    <option key={machine.id} value={machine.id}>
                                        {machineOptionLabel(machine)}
                                    </option>
                                ))}
                            </SelectControl>
                        ) : selectedMachine ? (
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--app-subtle-bg)] px-2.5 py-1 text-xs text-[var(--app-hint)]">
                                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                                <span className="max-w-[160px] truncate">{machineOptionLabel(selectedMachine)}</span>
                            </span>
                        ) : null}
                    </div>
                </div>

                <div inert={busy} className="flex flex-wrap items-center gap-1.5 border-b border-[var(--app-divider)] px-4 py-2">
                    <button
                        type="button"
                        onClick={() => {
                            setQuery('')
                            setIsCreatingInline(false)
                            setViewMode((mode) => mode === 'recent' ? 'browse' : 'recent')
                        }}
                        aria-pressed={viewMode === 'recent'}
                        className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                            viewMode === 'recent'
                                ? 'bg-[var(--app-link)]/15 text-[var(--app-link)]'
                                : 'bg-[var(--app-subtle-bg)] text-[var(--app-fg)] hover:bg-[var(--app-secondary-bg)]'
                        }`}
                    >
                        {t('newSession.shortcuts.recent')}
                    </button>

                    {showHomeShortcut && homeDir ? (
                        <button
                            type="button"
                            onClick={() => browseTo(homeDir)}
                            className="rounded-md bg-[var(--app-subtle-bg)] px-2.5 py-1.5 text-xs text-[var(--app-fg)] transition-colors hover:bg-[var(--app-secondary-bg)]"
                            title={homeDir}
                        >
                            {t('newSession.shortcuts.home')}
                        </button>
                    ) : null}

                    {workspaceRoots.map((root) => (
                        <button
                            key={root}
                            type="button"
                            onClick={() => browseTo(root)}
                            className="max-w-[160px] truncate rounded-md bg-[var(--app-subtle-bg)] px-2.5 py-1.5 text-xs text-[var(--app-fg)] transition-colors hover:bg-[var(--app-secondary-bg)]"
                            title={root}
                        >
                            {getFriendlyFolderName(root) || root}
                        </button>
                    ))}

                    {workspaceRoots.length === 0 && drives.map((drive) => (
                        <button
                            key={drive.path}
                            type="button"
                            data-testid={`drive-shortcut-${drive.label}`}
                            onClick={() => browseTo(drive.path)}
                            aria-pressed={viewMode === 'browse' && !query && Boolean(currentDir && isPathWithinRoot(currentDir, drive.path))}
                            className="rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 py-1 font-mono text-xs text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] aria-pressed:border-[var(--app-link)]/40 aria-pressed:bg-[var(--app-link)]/10"
                            title={drive.path}
                        >
                            {drive.label}
                        </button>
                    ))}
                </div>

                <div className="border-b border-[var(--app-divider)] px-4 py-3">
                    <div className="relative flex items-center">
                        <SearchIcon className="pointer-events-none absolute left-3 h-4 w-4 text-[var(--app-hint)]" />
                        <input
                            ref={searchInputRef}
                            type="text"
                            data-testid="folder-search-input"
                            value={query}
                            onChange={(e) => {
                                setActiveKey(null)
                                setMissingTypedPath(null)
                                setQuery(e.target.value)
                                setCreateError(null)
                            }}
                            disabled={busy || isCreatingInline}
                            autoCapitalize="none"
                            autoComplete="off"
                            spellCheck={false}
                            role="combobox"
                            aria-autocomplete="list"
                            aria-expanded={suggestionRows.length > 0}
                            aria-controls={suggestionRows.length ? suggestionListId : undefined}
                            aria-activedescendant={showSuggestions && activeRow ? suggestionListId + '-' + activeIndex : undefined}
                            onPaste={handleSearchPaste}
                            onKeyDown={handleSearchKeyDown}
                            placeholder={t('newSession.folderSearchPlaceholder')}
                            aria-label={t('newSession.folderSearchPlaceholder')}
                            className="w-full rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] py-2 pl-9 pr-9 text-sm text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none focus:ring-2 focus:ring-[var(--app-link)]"
                        />
                        {query ? (
                            <button
                                type="button"
                                onClick={() => {
                                    setQuery('')
                                    setCreateError(null)
                                    searchInputRef.current?.focus()
                                }}
                                disabled={busy}
                                aria-label={t('sessions.search.clear')}
                                className="absolute right-2 flex h-6 w-6 items-center justify-center rounded-full text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                            >
                                <CloseIcon className="h-3.5 w-3.5" />
                            </button>
                        ) : null}
                    </div>
                </div>

                {showSuggestions ? (
                    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 py-2">
                        {invalidPathMessage ? (
                            <div className="mx-2 my-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-900/20 dark:text-red-400">
                                {invalidPathMessage}
                            </div>
                        ) : null}

                        {createError ? (
                            <div className="mx-2 mb-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-900/20 dark:text-red-400">
                                {createError}
                            </div>
                        ) : null}

                        {completion && completionState.status === 'loading' ? (
                            <div className="px-3 py-1.5 text-xs text-[var(--app-hint)]">
                                {t('newSession.searchingPaths')}
                            </div>
                        ) : null}

                        {suggestionRows.length > 0 ? (
                            <div className="flex flex-col gap-0.5" role="listbox" id={suggestionListId} aria-label={t('newSession.selectFolder')}>
                                {suggestionRows.map((row, index) => {
                                    const active = row === activeRow
                                    const isCreate = row.kind === 'create'
                                    const isUse = row.kind === 'use' || row.kind === 'verify'
                                    return (
                                        <button
                                            key={row.key}
                                            type="button"
                                            role="option"
                                            tabIndex={-1}
                                            id={suggestionListId + '-' + index}
                                            aria-selected={active}
                                            data-testid={
                                                isCreate
                                                    ? 'create-and-use-path-btn'
                                                    : isUse
                                                        ? 'use-typed-path-btn'
                                                        : 'folder-suggestion-item'
                                            }
                                            disabled={busy}
                                            onMouseEnter={() => setActiveKey(row.key)}
                                            onClick={() => activateSuggestion(row)}
                                            className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left transition-colors ${
                                                isCreate
                                                    ? active
                                                        ? 'bg-[var(--app-link)]/15 text-[var(--app-link)]'
                                                        : 'bg-[var(--app-link)]/10 text-[var(--app-link)] hover:bg-[var(--app-link)]/15'
                                                    : active
                                                        ? 'bg-[var(--app-subtle-bg)] text-[var(--app-fg)]'
                                                        : 'text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]'
                                            }`}
                                        >
                                            {isCreate ? (
                                                <PlusIcon className="h-4 w-4 shrink-0 text-[var(--app-link)]" />
                                            ) : (
                                                <FolderIcon className="h-4 w-4 shrink-0 text-amber-500" />
                                            )}
                                            <div className="min-w-0 flex-1">
                                                <div className="truncate text-sm font-medium">
                                                    {row.label}
                                                </div>
                                                {row.sublabel && row.sublabel !== row.label ? (
                                                    <div className="truncate font-mono text-[11px] text-[var(--app-hint)]">
                                                        {row.sublabel}
                                                    </div>
                                                ) : null}
                                            </div>
                                            {row.isGitRepo ? (
                                                <span className="shrink-0 rounded border border-amber-500/25 bg-orange-500/10 px-1.5 py-0.5 text-[10px] font-medium text-orange-500">
                                                    Git
                                                </span>
                                            ) : null}
                                        </button>
                                    )
                                })}
                            </div>
                        ) : !invalidPathMessage && completionState.status !== 'loading' ? (
                            <div className="flex flex-1 items-center justify-center py-8 text-sm text-[var(--app-hint)]">
                                {t('newSession.noMatchingFolders')}
                            </div>
                        ) : null}
                    </div>
                ) : (
                    <>

                        {viewMode === 'browse' && currentDir ? (
                            <div inert={busy} className="flex items-center gap-1 border-b border-[var(--app-divider)] bg-[var(--app-secondary-bg)]/30 px-3 py-1.5 text-xs">
                                <button
                                    type="button"
                                    data-testid="folder-go-up-btn"
                                    onClick={handleGoUp}
                                    disabled={!canGoUp || isLoadingDir}
                                    aria-label={t('browse.goUp')}
                                    title={t('browse.goUp')}
                                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] disabled:opacity-30"
                                >
                                    <ArrowUpIcon className="h-3.5 w-3.5" />
                                </button>

                                <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap">
                                    {isWindowsMachine && workspaceRoots.length === 0 ? (
                                        <>
                                            <button
                                                type="button"
                                                disabled={!drivesEndpointSupported}
                                                onClick={() => {
                                                    if (drivesEndpointSupported) browseTo('__drives__')
                                                }}
                                                className="shrink-0 text-[var(--app-hint)] hover:underline disabled:no-underline"
                                            >
                                                {t('newSession.shortcuts.thisPc')}
                                            </button>
                                            {breadcrumbs.length > 0 ? (
                                                <span className="shrink-0 text-[var(--app-hint)]">›</span>
                                            ) : null}
                                        </>
                                    ) : null}

                                    {breadcrumbs.map((crumb, index) => (
                                        <span key={crumb.path} className="flex shrink-0 items-center gap-1">
                                            {index > 0 ? <span className="text-[var(--app-hint)]">›</span> : null}
                                            <button
                                                type="button"
                                                onClick={() => browseTo(crumb.path)}
                                                className={`hover:underline ${
                                                    index === breadcrumbs.length - 1
                                                        ? 'font-medium text-[var(--app-fg)]'
                                                        : 'text-[var(--app-hint)]'
                                                }`}
                                            >
                                                {crumb.label}
                                            </button>
                                        </span>
                                    ))}
                                </div>

                                <div className="ml-2 flex shrink-0 items-center gap-1">
                                    <button
                                        type="button"
                                        onClick={handleToggleHidden}
                                        aria-pressed={showHidden}
                                        disabled={isLoadingDir}
                                        className={`rounded px-1.5 py-0.5 text-[11px] transition-colors ${
                                            showHidden
                                                ? 'bg-[var(--app-link)]/15 text-[var(--app-link)]'
                                                : 'text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                                        }`}
                                    >
                                        {t('newSession.showHiddenFolders')}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            if (currentDir) void loadDirectory(currentDir)
                                        }}
                                        disabled={isLoadingDir}
                                        aria-label={t('browse.refresh')}
                                        title={t('browse.refresh')}
                                        className="flex h-6 w-6 items-center justify-center rounded text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                                    >
                                        <RefreshIcon className={`h-3.5 w-3.5 ${isLoadingDir ? 'animate-spin' : ''}`} />
                                    </button>
                                </div>
                            </div>
                        ) : null}

                        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 py-2">
                            {viewMode === 'recent' ? (
                                allKnownPaths.length === 0 ? (
                                    <div className="flex flex-1 items-center justify-center py-8 text-sm text-[var(--app-hint)]">
                                        {t('newSession.noMatchingFolders')}
                                    </div>
                                ) : (
                                    <div className="flex flex-col gap-0.5">
                                        {allKnownPaths.slice(0, 30).map((path) => {
                                            const isSelected = machinePathKey(effectiveSelectedPath) === machinePathKey(path)
                                            return (
                                                <div
                                                    key={path}
                                                    className={`flex items-center gap-1 rounded-lg border border-transparent transition-colors ${
                                                        isSelected
                                                            ? 'border-[var(--app-link)]/40 bg-[var(--app-link)]/10 text-[var(--app-link)]'
                                                            : 'text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]'
                                                    }`}
                                                >
                                                    <button
                                                        type="button"
                                                        onClick={() => setDraftSelectedPath(path)}
                                                        onDoubleClick={() => onConfirm(path, machineId)}
                                                        className="flex min-h-10 min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left"
                                                    >
                                                        <FolderIcon className="h-4 w-4 shrink-0 text-amber-500" />
                                                        <div className="min-w-0 flex-1">
                                                            <div className="truncate text-sm font-medium">
                                                                {getFriendlyFolderName(path) || path}
                                                            </div>
                                                            <div className="truncate font-mono text-[11px] text-[var(--app-hint)]">
                                                                {getParentDisplayPath(path) || path}
                                                            </div>
                                                        </div>
                                                        {isSelected ? <CheckIcon className="h-4 w-4 shrink-0 text-[var(--app-link)]" /> : null}
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            browseTo(path)
                                                        }}
                                                        aria-label={t('newSession.openFolder')}
                                                        title={t('newSession.openFolder')}
                                                        className="mr-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                                                    >
                                                        <ChevronRightIcon className="h-4 w-4" />
                                                    </button>
                                                </div>
                                            )
                                        })}
                                    </div>
                                )
                            ) : (
                                <>
                                    {dirError ? (
                                        <div className="mx-2 my-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-900/20 dark:text-red-400">
                                            {dirError}
                                        </div>
                                    ) : null}

                                    {isLoadingDir && browseDirectories.length === 0 ? (
                                        <div className="flex flex-1 items-center justify-center py-8 text-sm text-[var(--app-hint)]">
                                            {t('loading')}
                                        </div>
                                    ) : browseDirectories.length === 0 && !dirError ? (
                                        <div className="flex flex-1 items-center justify-center py-6 text-sm text-[var(--app-hint)]">
                                            {t('browse.empty')}
                                        </div>
                                    ) : (
                                        <div inert={busy} className="flex flex-col gap-0.5">
                                            {browseDirectories.map((entry) => {
                                                const isDriveEntry = currentDir === '__drives__'
                                                const fullPath = isDriveEntry
                                                    ? sanitizeUserPathInput(entry.name)
                                                    : joinMachinePath(currentDir ?? '', entry.name, platform)
                                                const isSelected = !isDriveEntry
                                                    && machinePathKey(effectiveSelectedPath) === machinePathKey(fullPath)
                                                return (
                                                    <div
                                                        key={entry.name}
                                                        className={`flex items-center gap-1 rounded-lg border border-transparent transition-colors ${
                                                            isSelected
                                                                ? 'border-[var(--app-link)]/40 bg-[var(--app-link)]/10 text-[var(--app-link)]'
                                                                : 'text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]'
                                                        }`}
                                                    >
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                if (isDriveEntry) {
                                                                    browseTo(fullPath)
                                                                    return
                                                                }
                                                                setDraftSelectedPath(fullPath)
                                                            }}
                                                            onDoubleClick={() => {
                                                                browseTo(fullPath)
                                                            }}
                                                            className="flex min-h-10 min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left"
                                                        >
                                                            <FolderIcon className="h-4 w-4 shrink-0 text-amber-500" />
                                                            <span className="min-w-0 truncate text-sm">
                                                                {entry.name}
                                                            </span>
                                                            {entry.isGitRepo ? (
                                                                <span className="shrink-0 rounded border border-amber-500/25 bg-orange-500/10 px-1.5 py-0.5 text-[10px] font-medium text-orange-500">
                                                                    Git
                                                                </span>
                                                            ) : null}
                                                            {isSelected ? (
                                                                <CheckIcon className="ml-auto h-4 w-4 shrink-0 text-[var(--app-link)]" />
                                                            ) : null}
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => browseTo(fullPath)}
                                                            aria-label={t('newSession.openFolder')}
                                                            title={t('newSession.openFolder')}
                                                            className="mr-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                                                        >
                                                            <ChevronRightIcon className="h-4 w-4" />
                                                        </button>
                                                    </div>
                                                )
                                            })}
                                        </div>
                                    )}

                                    {currentDir && currentDir !== '__drives__' && !dirError ? (
                                        <div className="mt-2">
                                            {isCreatingInline ? (
                                                <div className="flex flex-col gap-1.5 px-2 py-1">
                                                    <div className="flex items-center gap-1.5">
                                                        <input
                                                            ref={newFolderInputRef}
                                                            type="text"
                                                            data-testid="new-folder-name-input"
                                                            value={newFolderName}
                                                            onChange={(e) => {
                                                                setNewFolderName(e.target.value)
                                                                setCreateError(null)
                                                            }}
                                                            onKeyDown={(e) => {
                                                                if (e.key === 'Enter') {
                                                                    e.preventDefault()
                                                                    void handleCreateInlineFolder()
                                                                }
                                                            }}
                                                            disabled={busy}
                                                            placeholder={t('newSession.newFolderPlaceholder')}
                                                            className="min-w-0 flex-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 py-1.5 text-sm text-[var(--app-fg)] focus:outline-none focus:ring-2 focus:ring-[var(--app-link)]"
                                                        />
                                                        <Button
                                                            type="button"
                                                            size="sm"
                                                            data-testid="create-folder-submit-btn"
                                                            disabled={busy || !newFolderName.trim()}
                                                            onClick={() => void handleCreateInlineFolder()}
                                                        >
                                                            {busy
                                                                ? t('newSession.creatingFolder')
                                                                : t('newSession.createFolder')}
                                                        </Button>
                                                        <Button
                                                            type="button"
                                                            size="sm"
                                                            variant="secondary"
                                                            disabled={busy}
                                                            onClick={() => {
                                                                setIsCreatingInline(false)
                                                                setNewFolderName('')
                                                                setCreateError(null)
                                                            }}
                                                        >
                                                            {t('button.cancel')}
                                                        </Button>
                                                    </div>
                                                    {createError ? (
                                                        <div className="text-xs text-red-600 dark:text-red-400">
                                                            {createError}
                                                        </div>
                                                    ) : null}
                                                </div>
                                            ) : (
                                                <button
                                                    type="button"
                                                    data-testid="new-folder-here-btn"
                                                    onClick={() => {
                                                        setCreateError(null)
                                                        setIsCreatingInline(true)
                                                    }}
                                                    className="flex w-full items-center gap-2 rounded-lg border border-dashed border-[var(--app-border)] px-2.5 py-2.5 text-left text-xs font-medium text-[var(--app-link)] transition-colors hover:bg-[var(--app-subtle-bg)]"
                                                >
                                                    <PlusIcon className="h-3.5 w-3.5 shrink-0" />
                                                    <span>{t('newSession.newFolderHere')}</span>
                                                </button>
                                            )}
                                        </div>
                                    ) : null}
                                </>
                            )}
                        </div>
                    </>
                )}

                <div className="flex shrink-0 flex-col gap-2 border-t border-[var(--app-divider)] px-4 py-3 sm:flex-row sm:items-center">
                    <div
                        className="min-w-0 overflow-x-auto whitespace-nowrap font-mono text-xs text-[var(--app-hint)] sm:flex-1"
                        title={effectiveSelectedPath || undefined}
                        data-testid="folder-picker-selected-path"
                    >
                        {effectiveSelectedPath || t('newSession.noFolderSelected')}
                    </div>
                    <div className="ml-auto flex shrink-0 items-center gap-2">
                        <Button type="button" variant="secondary" size="sm" onClick={onClose}>
                            {t('button.cancel')}
                        </Button>
                        <Button
                            type="button"
                            size="sm"
                            data-testid="confirm-folder-btn"
                            disabled={!canConfirm}
                            onClick={() => {
                                if (!canConfirm) return
                                if (showSuggestions && activeRow) activateSuggestion(activeRow)
                                else onConfirm(effectiveSelectedPath, machineId)
                            }}
                        >
                            {pendingAction === 'verify' ? t('newSession.searchingPaths')
                                : pendingAction === 'create' ? t('newSession.creatingFolder')
                                : activeRow?.kind === 'create' ? t('newSession.createFolder')
                                : t('newSession.confirmFolder')}
                        </Button>
                    </div>
                </div>
            </DialogContent>
        </Dialog>
    )
}
