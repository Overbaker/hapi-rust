import {
    useCallback,
    useEffect,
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
import {
    getFriendlyFolderName,
    getParentDisplayPath,
    isWindowsPath,
    joinMachinePath,
    parentMachinePath,
    parsePathBreadcrumbs,
    rankPathSuggestions,
    sanitizeUserPathInput,
    splitPathForCompletion,
} from '@/utils/path'

type CreateMachineDirectoryResponse = {
    success: boolean
    path?: string
    error?: string
}

type ApiClientWithCreateDir = ApiClient & {
    createMachineDirectory?: (machineId: string, path: string) => Promise<CreateMachineDirectoryResponse>
}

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

function getMachineTitle(machine: Machine): string {
    if (machine.metadata?.displayName) return machine.metadata.displayName
    if (machine.metadata?.host) return machine.metadata.host
    return machine.id.slice(0, 8)
}

function normalizePathForCompare(path: string): string {
    const normalized = path.trim().replace(/[\\/]+/g, '/')
    if (normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)) {
        return normalized.toLowerCase()
    }
    if (/^[A-Za-z]:$/.test(normalized)) {
        return `${normalized.toLowerCase()}/`
    }
    return normalized.replace(/\/+$/, '').toLowerCase()
}

function isPathWithinRoot(candidate: string, root: string): boolean {
    const c = normalizePathForCompare(candidate)
    const r = normalizePathForCompare(root)
    if (!c || !r) return false
    return c === r || c.startsWith(r.endsWith('/') ? r : `${r}/`)
}

function isAbsoluteMachinePath(path: string): boolean {
    return /^(\/|~([\\/]|$)|[A-Za-z]:([\\/]|$)|\\\\)/.test(path.trim())
}

function isUnsupportedCreateDirError(message: string): boolean {
    return /\b404\b|not\s+found|unknown\s+rpc|unsupported|not\s+implemented|cannot\s+post/i.test(message)
}

function isWorkspaceRootRestrictionError(message: string | undefined): boolean {
    if (!message) return false
    return /workspace.?root|outside.*root|not\s+allowed/i.test(message)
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
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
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

function RefreshIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <polyline points="23 4 23 10 17 10" />
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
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

function CheckIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <polyline points="20 6 9 17 4 12" />
        </svg>
    )
}

function CloseIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
    )
}

function PlusIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
    )
}

type SuggestionRow = {
    key: string
    kind: 'create' | 'use' | 'completion' | 'select'
    path: string
    label: string
    sublabel: string
    isGitRepo?: boolean
}

type CompletionState = {
    parentDir: string
    status: 'idle' | 'loading' | 'loaded' | 'error'
    entries: MachineDirectoryEntry[]
    error?: string
}

export function FolderPickerModal(props: FolderPickerModalProps) {
    const {
        isOpen,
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
    const titleId = useId()
    const searchInputRef = useRef<HTMLInputElement>(null)
    const newFolderInputRef = useRef<HTMLInputElement>(null)
    const browseReqIdRef = useRef(0)
    const completionReqIdRef = useRef(0)

    const [query, setQuery] = useState('')
    const [activeSuggestionIndex, setActiveSuggestionIndex] = useState(0)
    const [viewMode, setViewMode] = useState<'browse' | 'recent'>('browse')
    const [currentDir, setCurrentDir] = useState<string | null>(null)
    const [draftSelectedPath, setDraftSelectedPath] = useState(selectedPath)
    const [entries, setEntries] = useState<MachineDirectoryEntry[]>([])
    const [isLoadingDir, setIsLoadingDir] = useState(false)
    const [dirError, setDirError] = useState<string | null>(null)
    const [showHidden, setShowHidden] = useState<boolean>(readShowHidden)
    const [drives, setDrives] = useState<Array<{ label: string; path: string }>>([])
    const [drivesEndpointSupported, setDrivesEndpointSupported] = useState(false)

    const [completionState, setCompletionState] = useState<CompletionState>({
        parentDir: '',
        status: 'idle',
        entries: [],
    })

    const [isCreatingInline, setIsCreatingInline] = useState(false)
    const [newFolderName, setNewFolderName] = useState('')
    const [isSubmittingCreate, setIsSubmittingCreate] = useState(false)
    const [createError, setCreateError] = useState<string | null>(null)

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
        platform === 'win32'
        || Boolean(homeDir && isWindowsPath(homeDir))
        || Boolean(selectedPath && isWindowsPath(selectedPath))
        || recentPaths.some(isWindowsPath)
        || workspaceRoots.some(isWindowsPath)
    ), [homeDir, platform, recentPaths, selectedPath, workspaceRoots])

    const allKnownPaths = useMemo(() => {
        const seen = new Set<string>()
        const merged: string[] = []
        for (const p of [...recentPaths, ...knownPaths]) {
            if (!p || seen.has(p)) continue
            if (workspaceRoots.length > 0 && !workspaceRoots.some((root) => isPathWithinRoot(p, root))) {
                continue
            }
            seen.add(p)
            merged.push(p)
        }
        return merged
    }, [knownPaths, recentPaths, workspaceRoots])

    const knownPathsNormalizedSet = useMemo(() => {
        const set = new Set<string>()
        for (const p of allKnownPaths) {
            set.add(normalizePathForCompare(p))
        }
        return set
    }, [allKnownPaths])

    const sanitizedQuery = useMemo(() => sanitizeUserPathInput(query), [query])
    const completion = useMemo(() => splitPathForCompletion(sanitizedQuery), [sanitizedQuery])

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
                    if (options?.syncDraft && candidate !== '__drives__') {
                        setDraftSelectedPath(candidate)
                    }
                    setIsLoadingDir(false)
                    return
                }
                lastError = result.error ?? 'Failed to list directory'
            } catch (e) {
                if (reqId !== browseReqIdRef.current) return
                lastError = apiErrorMessage(e, 'Failed to list directory')
            }
        }

        if (reqId !== browseReqIdRef.current) return
        setEntries([])
        setDirError(lastError)
        setIsLoadingDir(false)
    }, [api, machineId, showHidden])

    // Initialize / reset modal state whenever it opens or machine changes.
    useEffect(() => {
        if (!isOpen) return
        setQuery('')
        setActiveSuggestionIndex(0)
        setViewMode('browse')
        setIsCreatingInline(false)
        setNewFolderName('')
        setCreateError(null)
        setCompletionState({ parentDir: '', status: 'idle', entries: [] })
        setDraftSelectedPath(selectedPath)

        if (!machineId) {
            setCurrentDir(null)
            setEntries([])
            setDirError(null)
            return
        }

        const startCandidates: string[] = []
        if (selectedPath.trim()) {
            const clean = sanitizeUserPathInput(selectedPath)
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
            void loadDirectory(first, { fallbackPaths: rest })
        }
    // Intentionally reset on open or machine switch; avoid resetting when selectedPath changes externally while browsing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, machineId])

    // Auto-focus search input when modal opens.
    useEffect(() => {
        if (!isOpen || !autoFocusSearch) return
        const timer = window.setTimeout(() => {
            searchInputRef.current?.focus()
        }, 0)
        return () => window.clearTimeout(timer)
    }, [isOpen, autoFocusSearch])

    // Auto-focus inline new folder input when toggled open.
    useEffect(() => {
        if (!isCreatingInline) return
        newFolderInputRef.current?.focus()
    }, [isCreatingInline])

    // Escape key closes inline folder creator first, then modal.
    useEffect(() => {
        if (!isOpen) return
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            if (isCreatingInline) {
                setIsCreatingInline(false)
                setNewFolderName('')
                setCreateError(null)
                return
            }
            onClose()
        }
        window.addEventListener('keydown', handleKeyDown)
        return () => window.removeEventListener('keydown', handleKeyDown)
    }, [isOpen, isCreatingInline, onClose])

    // Fetch Windows drives via '__drives__' (falling back cleanly to derived drive letters on older runners).
    useEffect(() => {
        if (!isOpen || !machineId || !isWindowsMachine || workspaceRoots.length > 0) {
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
    }, [api, homeDir, isOpen, isWindowsMachine, knownPaths, machineId, recentPaths, selectedPath, workspaceRoots.length])

    // Debounced live filesystem completion when typing/pasting a path.
    useEffect(() => {
        if (!isOpen || !machineId || !completion) {
            setCompletionState((prev) => (
                prev.status === 'idle' && prev.parentDir === '' && prev.entries.length === 0
                    ? prev
                    : { parentDir: '', status: 'idle', entries: [] }
            ))
            return
        }
        const targetParent = completion.parentDir
        if (workspaceRoots.length > 0 && !workspaceRoots.some((root) => isPathWithinRoot(targetParent, root) || isPathWithinRoot(root, targetParent))) {
            setCompletionState((prev) => (
                prev.status === 'error' && prev.parentDir === targetParent && prev.error === 'outside workspace roots'
                    ? prev
                    : {
                        parentDir: targetParent,
                        status: 'error',
                        entries: [],
                        error: 'outside workspace roots',
                    }
            ))
            return
        }

        const reqId = ++completionReqIdRef.current
        setCompletionState((prev) => ({
            parentDir: targetParent,
            status: 'loading',
            entries: prev.parentDir === targetParent ? prev.entries : [],
        }))

        const timer = window.setTimeout(() => {
            void api.listMachineDirectory(machineId, targetParent, { includeHidden: showHidden })
                .then((result) => {
                    if (reqId !== completionReqIdRef.current) return
                    if (result.success && result.entries) {
                        setCompletionState({
                            parentDir: targetParent,
                            status: 'loaded',
                            entries: result.entries.filter((entry) => entry.type === 'directory'),
                        })
                    } else {
                        setCompletionState({
                            parentDir: targetParent,
                            status: 'error',
                            entries: [],
                            error: result.error,
                        })
                    }
                })
                .catch((e) => {
                    if (reqId !== completionReqIdRef.current) return
                    setCompletionState({
                        parentDir: targetParent,
                        status: 'error',
                        entries: [],
                        error: apiErrorMessage(e, 'Failed to list directory'),
                    })
                })
        }, COMPLETION_DEBOUNCE_MS)

        return () => window.clearTimeout(timer)
    }, [api, completion?.parentDir, isOpen, machineId, showHidden, workspaceRoots])

    const createDirectoryOnMachine = useCallback(async (targetPath: string): Promise<{
        ok: boolean
        path: string
        fallback?: boolean
        error?: string
    }> => {
        if (!machineId) {
            return { ok: false, path: targetPath, error: t('newSession.createFolderFailed') }
        }
        const createFn = (api as ApiClientWithCreateDir).createMachineDirectory
        if (typeof createFn !== 'function') {
            return { ok: true, path: targetPath, fallback: true }
        }
        try {
            const result = await createFn.call(api, machineId, targetPath)
            if (result.success) {
                return { ok: true, path: result.path ?? targetPath }
            }
            const errMsg = result.error ?? t('newSession.createFolderFailed')
            if (isUnsupportedCreateDirError(errMsg)) {
                return { ok: true, path: targetPath, fallback: true }
            }
            return { ok: false, path: targetPath, error: errMsg }
        } catch (e) {
            const errMsg = apiErrorMessage(e, t('newSession.createFolderFailed'))
            if (isUnsupportedCreateDirError(errMsg)) {
                return { ok: true, path: targetPath, fallback: true }
            }
            return { ok: false, path: targetPath, error: errMsg }
        }
    }, [api, machineId, t])

    const handleCreateAndUsePath = useCallback(async (targetPath: string) => {
        if (isSubmittingCreate) return
        setIsSubmittingCreate(true)
        setCreateError(null)
        try {
            const outcome = await createDirectoryOnMachine(targetPath)
            if (outcome.ok) {
                onConfirm(outcome.path, machineId)
                return
            }
            setCreateError(outcome.error ?? t('newSession.createFolderFailed'))
        } finally {
            setIsSubmittingCreate(false)
        }
    }, [createDirectoryOnMachine, isSubmittingCreate, machineId, onConfirm, t])

    const handleCreateInlineFolder = useCallback(async () => {
        if (!currentDir || currentDir === '__drives__' || isSubmittingCreate) return
        const trimmedName = newFolderName.trim()
        if (!trimmedName || /[\\/]/.test(trimmedName) || trimmedName === '.' || trimmedName === '..') {
            setCreateError(t('newSession.createFolderFailed'))
            return
        }
        const targetPath = joinMachinePath(currentDir, trimmedName, platform)
        setIsSubmittingCreate(true)
        setCreateError(null)
        try {
            const outcome = await createDirectoryOnMachine(targetPath)
            if (!outcome.ok) {
                setCreateError(outcome.error ?? t('newSession.createFolderFailed'))
                return
            }
            setDraftSelectedPath(outcome.path)
            setNewFolderName('')
            setIsCreatingInline(false)
            if (!outcome.fallback) {
                await loadDirectory(currentDir)
            }
        } finally {
            setIsSubmittingCreate(false)
        }
    }, [createDirectoryOnMachine, currentDir, isSubmittingCreate, loadDirectory, newFolderName, platform, t])

    const browseDirectories = useMemo(
        () => entries.filter((entry) => entry.type === 'directory'),
        [entries]
    )

    const isTypedPathOutsideRoots = useMemo(() => {
        if (!sanitizedQuery || workspaceRoots.length === 0) return false
        return !workspaceRoots.some((root) => isPathWithinRoot(sanitizedQuery, root))
    }, [sanitizedQuery, workspaceRoots])

    const suggestionRows = useMemo<SuggestionRow[]>(() => {
        if (!sanitizedQuery) return []

        if (!completion) {
            const currentDirChildPaths = currentDir && currentDir !== '__drives__'
                ? browseDirectories.map((entry) => joinMachinePath(currentDir, entry.name, platform))
                : []
            const ranked = rankPathSuggestions(sanitizedQuery, [
                ...allKnownPaths,
                ...currentDirChildPaths,
            ])
            return ranked.slice(0, 12).map((path) => ({
                key: `select:${path}`,
                kind: 'select',
                path,
                label: getFriendlyFolderName(path) || path,
                sublabel: getParentDisplayPath(path) || path,
            }))
        }

        const rows: SuggestionRow[] = []
        const seenPaths = new Set<string>()
        const parentMatchesState = completionState.parentDir
            && normalizePathForCompare(completionState.parentDir) === normalizePathForCompare(completion.parentDir)
        const prefixLower = completion.prefix.toLowerCase()

        const matchingLiveDirs = parentMatchesState
            ? completionState.entries
                .filter((entry) => !prefixLower || entry.name.toLowerCase().includes(prefixLower))
                .sort((a, b) => {
                    const aStarts = a.name.toLowerCase().startsWith(prefixLower) ? 0 : 1
                    const bStarts = b.name.toLowerCase().startsWith(prefixLower) ? 0 : 1
                    if (aStarts !== bStarts) return aStarts - bStarts
                    return a.name.localeCompare(b.name)
                })
            : []

        const normalizedTyped = normalizePathForCompare(sanitizedQuery)
        const exactEntryExists = Boolean(
            parentMatchesState
            && completionState.status === 'loaded'
            && (
                completion.prefix === ''
                || completionState.entries.some((entry) => entry.name.toLowerCase() === prefixLower)
            )
        )
        const knownExists = knownPathsNormalizedSet.has(normalizedTyped)
            || Boolean(currentDir && normalizePathForCompare(currentDir) === normalizedTyped)
        const typedPathDefinitelyMissing = Boolean(
            !isTypedPathOutsideRoots
            && isAbsoluteMachinePath(sanitizedQuery)
            && !knownExists
            && parentMatchesState
            && (
                (completionState.status === 'loaded' && !exactEntryExists)
                || (completionState.status === 'error' && !isWorkspaceRootRestrictionError(completionState.error))
            )
        )

        if (isAbsoluteMachinePath(sanitizedQuery) && !isTypedPathOutsideRoots) {
            if (typedPathDefinitelyMissing) {
                rows.push({
                    key: `create:${sanitizedQuery}`,
                    kind: 'create',
                    path: sanitizedQuery,
                    label: t('newSession.createAndUsePath', { name: getFriendlyFolderName(sanitizedQuery) || sanitizedQuery }),
                    sublabel: sanitizedQuery,
                })
            } else {
                rows.push({
                    key: `use:${sanitizedQuery}`,
                    kind: 'use',
                    path: sanitizedQuery,
                    label: t('newSession.useTypedPath', { path: sanitizedQuery }),
                    sublabel: sanitizedQuery,
                })
            }
            seenPaths.add(normalizedTyped)
        }

        for (const entry of matchingLiveDirs.slice(0, 10)) {
            const fullPath = joinMachinePath(completion.parentDir, entry.name, platform)
            const norm = normalizePathForCompare(fullPath)
            if (workspaceRoots.length > 0 && !workspaceRoots.some((root) => isPathWithinRoot(fullPath, root))) {
                continue
            }
            seenPaths.add(norm)
            rows.push({
                key: `completion:${fullPath}`,
                kind: 'completion',
                path: fullPath,
                label: entry.name,
                sublabel: fullPath,
                isGitRepo: entry.isGitRepo,
            })
        }

        if (matchingLiveDirs.length === 0) {
            const fallbackMatches = rankPathSuggestions(sanitizedQuery, allKnownPaths)
            for (const path of fallbackMatches.slice(0, 6)) {
                const norm = normalizePathForCompare(path)
                if (seenPaths.has(norm)) continue
                seenPaths.add(norm)
                rows.push({
                    key: `select:${path}`,
                    kind: 'select',
                    path,
                    label: getFriendlyFolderName(path) || path,
                    sublabel: getParentDisplayPath(path) || path,
                })
            }
        }

        return rows
    }, [
        allKnownPaths,
        browseDirectories,
        completion,
        completionState,
        currentDir,
        isTypedPathOutsideRoots,
        knownPathsNormalizedSet,
        platform,
        sanitizedQuery,
        t,
        workspaceRoots,
    ])

    useEffect(() => {
        setActiveSuggestionIndex(0)
    }, [sanitizedQuery, suggestionRows.length])

    const activateSuggestion = useCallback((row: SuggestionRow) => {
        if (row.kind === 'create') {
            void handleCreateAndUsePath(row.path)
            return
        }
        onConfirm(row.path, machineId)
    }, [handleCreateAndUsePath, machineId, onConfirm])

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
            setQuery(nextValue)
            setCreateError(null)
        }
    }, [])

    const handleSearchKeyDown = useCallback((event: ReactKeyboardEvent<HTMLInputElement>) => {
        if (suggestionRows.length === 0) return

        if (event.key === 'ArrowDown') {
            event.preventDefault()
            setActiveSuggestionIndex((idx) => (idx + 1) % suggestionRows.length)
            return
        }
        if (event.key === 'ArrowUp') {
            event.preventDefault()
            setActiveSuggestionIndex((idx) => (idx - 1 + suggestionRows.length) % suggestionRows.length)
            return
        }
        if (event.key === 'Tab') {
            const currentRow = suggestionRows[activeSuggestionIndex]
            const targetRow = currentRow && (currentRow.kind === 'completion' || currentRow.kind === 'select')
                ? currentRow
                : suggestionRows.find((row) => row.kind === 'completion' || row.kind === 'select')
            if (targetRow) {
                event.preventDefault()
                const sep = isWindowsPath(targetRow.path) || platform === 'win32' ? '\\' : '/'
                const filled = targetRow.path.endsWith(sep) ? targetRow.path : `${targetRow.path}${sep}`
                setQuery(filled)
            }
            return
        }
        if (event.key === 'Enter') {
            const row = suggestionRows[activeSuggestionIndex] ?? suggestionRows[0]
            if (row) {
                event.preventDefault()
                activateSuggestion(row)
            }
        }
    }, [activateSuggestion, activeSuggestionIndex, platform, suggestionRows])

    const activeWorkspaceRoot = useMemo(() => {
        if (workspaceRoots.length === 0 || !currentDir) return null
        return workspaceRoots.find((root) => isPathWithinRoot(currentDir, root)) ?? null
    }, [currentDir, workspaceRoots])

    const breadcrumbs = useMemo(() => {
        if (!currentDir || currentDir === '__drives__') return []
        const allCrumbs = parsePathBreadcrumbs(currentDir)
        if (!activeWorkspaceRoot) return allCrumbs
        const rootNorm = normalizePathForCompare(activeWorkspaceRoot)
        const startIdx = allCrumbs.findIndex((crumb) => normalizePathForCompare(crumb.path) === rootNorm)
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
                void loadDirectory('__drives__')
            }
            return
        }
        void loadDirectory(parent)
    }, [canGoUp, currentDir, drivesEndpointSupported, isWindowsMachine, loadDirectory, workspaceRoots.length])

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
        if (draftSelectedPath.trim()) return sanitizeUserPathInput(draftSelectedPath)
        if (currentDir && currentDir !== '__drives__') return currentDir
        return ''
    }, [currentDir, draftSelectedPath])

    const isEffectivePathOutsideRoots = useMemo(() => {
        if (!effectiveSelectedPath || workspaceRoots.length === 0) return false
        return !workspaceRoots.some((root) => isPathWithinRoot(effectiveSelectedPath, root))
    }, [effectiveSelectedPath, workspaceRoots])

    const canConfirm = Boolean(
        machineId
        && effectiveSelectedPath
        && !isEffectivePathOutsideRoots
        && !isSubmittingCreate
    )

    const showHomeShortcut = Boolean(
        homeDir
        && (workspaceRoots.length === 0 || workspaceRoots.some((root) => isPathWithinRoot(homeDir, root)))
    )

    if (!isOpen) return null

    const showSuggestions = sanitizedQuery.length > 0

    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3"
            onClick={(event) => {
                if (event.target === event.currentTarget) onClose()
            }}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                className="flex max-h-[85vh] w-[calc(100vw-24px)] max-w-[600px] flex-col overflow-hidden rounded-2xl border border-[var(--app-border)] bg-[var(--app-dialog-bg,var(--app-bg))] shadow-2xl"
            >
                {/* Header */}
                <div className="flex items-center gap-2 border-b border-[var(--app-divider)] px-4 py-3">
                    <h2 id={titleId} className="text-sm font-semibold text-[var(--app-fg)]">
                        {t('newSession.selectFolder')}
                    </h2>

                    <div className="ml-auto flex items-center gap-2">
                        {machines.length > 1 ? (
                            <SelectControl
                                aria-label={t('newSession.machine')}
                                value={machineId ?? ''}
                                onChange={(e) => onMachineChange(e.target.value)}
                                className="rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] py-1 pl-2 text-xs text-[var(--app-fg)]"
                            >
                                {machines.map((machine) => (
                                    <option key={machine.id} value={machine.id}>
                                        {getMachineTitle(machine)}
                                    </option>
                                ))}
                            </SelectControl>
                        ) : selectedMachine ? (
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--app-subtle-bg)] px-2.5 py-1 text-xs text-[var(--app-hint)]">
                                <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                                <span className="max-w-[160px] truncate">{getMachineTitle(selectedMachine)}</span>
                            </span>
                        ) : null}

                        <button
                            type="button"
                            onClick={onClose}
                            aria-label={t('button.close')}
                            className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                        >
                            <CloseIcon className="h-4 w-4" />
                        </button>
                    </div>
                </div>

                {/* Unified Search + Direct Path Bar */}
                <div className="border-b border-[var(--app-divider)] px-4 py-3">
                    <div className="relative flex items-center">
                        <SearchIcon className="pointer-events-none absolute left-3 h-4 w-4 text-[var(--app-hint)]" />
                        <input
                            ref={searchInputRef}
                            type="text"
                            data-testid="folder-search-input"
                            value={query}
                            onChange={(e) => {
                                setQuery(e.target.value)
                                setCreateError(null)
                            }}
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
                                aria-label={t('button.close')}
                                className="absolute right-2 flex h-6 w-6 items-center justify-center rounded-full text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                            >
                                <CloseIcon className="h-3.5 w-3.5" />
                            </button>
                        ) : null}
                    </div>
                    <div className="mt-1.5 text-[11px] text-[var(--app-hint)]">
                        {t('newSession.pathPasteHint')}
                    </div>
                </div>

                {/* Main Content Area: Smart Suggestions OR Shortcuts + Breadcrumbs + Folder List */}
                {showSuggestions ? (
                    <div className="flex min-h-[260px] flex-1 flex-col overflow-y-auto px-2 py-2">
                        {isTypedPathOutsideRoots ? (
                            <div className="mx-2 my-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-900/20 dark:text-red-400">
                                {t('newSession.directoryOutsideWorkspaceRoots')}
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
                            <div className="flex flex-col gap-0.5" role="listbox">
                                {suggestionRows.map((row, index) => {
                                    const active = index === activeSuggestionIndex
                                    const isCreate = row.kind === 'create'
                                    const isUse = row.kind === 'use'
                                    return (
                                        <button
                                            key={row.key}
                                            type="button"
                                            role="option"
                                            aria-selected={active}
                                            data-testid={
                                                isCreate
                                                    ? 'create-and-use-path-btn'
                                                    : isUse
                                                        ? 'use-typed-path-btn'
                                                        : 'folder-suggestion-item'
                                            }
                                            disabled={isSubmittingCreate}
                                            onMouseEnter={() => setActiveSuggestionIndex(index)}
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
                                                <span className="shrink-0 rounded bg-orange-500/10 px-1.5 py-0.5 text-[10px] font-medium text-orange-500">
                                                    Git
                                                </span>
                                            ) : null}
                                        </button>
                                    )
                                })}
                            </div>
                        ) : !isTypedPathOutsideRoots && completionState.status !== 'loading' ? (
                            <div className="flex flex-1 items-center justify-center py-8 text-sm text-[var(--app-hint)]">
                                {t('newSession.noMatchingFolders')}
                            </div>
                        ) : null}
                    </div>
                ) : (
                    <>
                        {/* Quick-Jump Shortcuts Bar */}
                        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--app-divider)] px-4 py-2">
                            <button
                                type="button"
                                onClick={() => setViewMode((mode) => (mode === 'recent' ? 'browse' : 'recent'))}
                                aria-pressed={viewMode === 'recent'}
                                className={`rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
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
                                    onClick={() => {
                                        setViewMode('browse')
                                        void loadDirectory(homeDir, { syncDraft: true })
                                    }}
                                    className="rounded-full bg-[var(--app-subtle-bg)] px-2.5 py-1 text-xs text-[var(--app-fg)] transition-colors hover:bg-[var(--app-secondary-bg)]"
                                    title={homeDir}
                                >
                                    {t('newSession.shortcuts.home')}
                                </button>
                            ) : null}

                            {workspaceRoots.map((root) => (
                                <button
                                    key={root}
                                    type="button"
                                    onClick={() => {
                                        setViewMode('browse')
                                        void loadDirectory(root, { syncDraft: true })
                                    }}
                                    className="max-w-[160px] truncate rounded-full bg-[var(--app-subtle-bg)] px-2.5 py-1 text-xs text-[var(--app-fg)] transition-colors hover:bg-[var(--app-secondary-bg)]"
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
                                    onClick={() => {
                                        setViewMode('browse')
                                        void loadDirectory(drive.path, { syncDraft: true })
                                    }}
                                    className="rounded-full border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 py-0.5 font-mono text-xs text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)]"
                                    title={drive.path}
                                >
                                    {drive.label}
                                </button>
                            ))}
                        </div>

                        {/* Clickable Breadcrumb Bar (Browse Mode) */}
                        {viewMode === 'browse' && currentDir ? (
                            <div className="flex items-center gap-1 border-b border-[var(--app-divider)] bg-[var(--app-secondary-bg)]/30 px-3 py-1.5 text-xs">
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
                                                    if (drivesEndpointSupported) void loadDirectory('__drives__')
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
                                                onClick={() => void loadDirectory(crumb.path, { syncDraft: true })}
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

                        {/* Directory / Recent List */}
                        <div className="flex min-h-[240px] flex-1 flex-col overflow-y-auto px-2 py-2">
                            {viewMode === 'recent' ? (
                                allKnownPaths.length === 0 ? (
                                    <div className="flex flex-1 items-center justify-center py-8 text-sm text-[var(--app-hint)]">
                                        {t('newSession.noMatchingFolders')}
                                    </div>
                                ) : (
                                    <div className="flex flex-col gap-0.5">
                                        {allKnownPaths.slice(0, 30).map((path) => {
                                            const isSelected = normalizePathForCompare(effectiveSelectedPath) === normalizePathForCompare(path)
                                            return (
                                                <div
                                                    key={path}
                                                    className={`flex items-center gap-1 rounded-lg transition-colors ${
                                                        isSelected
                                                            ? 'bg-[var(--app-link)]/10 text-[var(--app-link)]'
                                                            : 'text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]'
                                                    }`}
                                                >
                                                    <button
                                                        type="button"
                                                        onClick={() => setDraftSelectedPath(path)}
                                                        onDoubleClick={() => onConfirm(path, machineId)}
                                                        className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left"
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
                                                            setViewMode('browse')
                                                            setDraftSelectedPath(path)
                                                            void loadDirectory(path)
                                                        }}
                                                        aria-label={t('newSession.openFolder')}
                                                        title={t('newSession.openFolder')}
                                                        className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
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
                                        <div className="flex flex-col gap-0.5">
                                            {browseDirectories.map((entry) => {
                                                const isDriveEntry = currentDir === '__drives__'
                                                const fullPath = isDriveEntry
                                                    ? sanitizeUserPathInput(entry.name)
                                                    : joinMachinePath(currentDir ?? '', entry.name, platform)
                                                const isSelected = !isDriveEntry
                                                    && normalizePathForCompare(effectiveSelectedPath) === normalizePathForCompare(fullPath)
                                                return (
                                                    <div
                                                        key={entry.name}
                                                        className={`flex items-center gap-1 rounded-lg transition-colors ${
                                                            isSelected
                                                                ? 'bg-[var(--app-link)]/10 text-[var(--app-link)]'
                                                                : 'text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]'
                                                        }`}
                                                    >
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                if (isDriveEntry) {
                                                                    void loadDirectory(fullPath, { syncDraft: true })
                                                                    return
                                                                }
                                                                setDraftSelectedPath(fullPath)
                                                            }}
                                                            onDoubleClick={() => {
                                                                void loadDirectory(fullPath, { syncDraft: true })
                                                            }}
                                                            className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left"
                                                        >
                                                            <FolderIcon className="h-4 w-4 shrink-0 text-amber-500" />
                                                            <span className="min-w-0 flex-1 truncate text-sm">
                                                                {entry.name}
                                                            </span>
                                                            {entry.isGitRepo ? (
                                                                <span className="shrink-0 rounded bg-orange-500/10 px-1.5 py-0.5 text-[10px] font-medium text-orange-500">
                                                                    Git
                                                                </span>
                                                            ) : null}
                                                            {isSelected ? (
                                                                <CheckIcon className="h-4 w-4 shrink-0 text-[var(--app-link)]" />
                                                            ) : null}
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => void loadDirectory(fullPath, { syncDraft: true })}
                                                            aria-label={t('newSession.openFolder')}
                                                            title={t('newSession.openFolder')}
                                                            className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--app-hint)] hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)]"
                                                        >
                                                            <ChevronRightIcon className="h-4 w-4" />
                                                        </button>
                                                    </div>
                                                )
                                            })}
                                        </div>
                                    )}

                                    {/* Inline + New folder here… */}
                                    {currentDir && currentDir !== '__drives__' && !dirError ? (
                                        <div className="mt-2 border-t border-[var(--app-divider)] pt-2">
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
                                                            disabled={isSubmittingCreate}
                                                            placeholder={t('newSession.newFolderPlaceholder')}
                                                            className="min-w-0 flex-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 py-1.5 text-sm text-[var(--app-fg)] focus:outline-none focus:ring-2 focus:ring-[var(--app-link)]"
                                                        />
                                                        <Button
                                                            type="button"
                                                            size="sm"
                                                            data-testid="create-folder-submit-btn"
                                                            disabled={isSubmittingCreate || !newFolderName.trim()}
                                                            onClick={() => void handleCreateInlineFolder()}
                                                        >
                                                            {isSubmittingCreate
                                                                ? t('newSession.creatingFolder')
                                                                : t('newSession.createFolder')}
                                                        </Button>
                                                        <Button
                                                            type="button"
                                                            size="sm"
                                                            variant="secondary"
                                                            disabled={isSubmittingCreate}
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
                                                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-[var(--app-link)] transition-colors hover:bg-[var(--app-subtle-bg)]"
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

                {/* Footer */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--app-divider)] px-4 py-3">
                    <div
                        className="min-w-0 flex-1 truncate font-mono text-xs text-[var(--app-hint)]"
                        title={effectiveSelectedPath || undefined}
                        data-testid="folder-picker-selected-path"
                    >
                        {effectiveSelectedPath || t('newSession.noFolderSelected')}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                        <Button type="button" variant="secondary" size="sm" onClick={onClose}>
                            {t('button.cancel')}
                        </Button>
                        <Button
                            type="button"
                            size="sm"
                            data-testid="confirm-folder-btn"
                            disabled={!canConfirm}
                            onClick={() => {
                                if (canConfirm) onConfirm(effectiveSelectedPath, machineId)
                            }}
                        >
                            {t('newSession.confirmFolder')}
                        </Button>
                    </div>
                </div>
            </div>
        </div>
    )
}
