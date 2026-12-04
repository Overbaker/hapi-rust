import {
    useCallback,
    useEffect,
    useEffectEvent,
    useLayoutEffect,
    useId,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type CSSProperties,
    type KeyboardEvent as ReactKeyboardEvent,
    type ReactNode,
    type Ref,
} from 'react'
import { flushSync } from 'react-dom'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { useQueryClient } from '@tanstack/react-query'
import { apiErrorMessage, type ApiClient } from '@/api/client'
import type { Machine } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { getMachineTitle } from '@/hooks/useMachineLabels'
import { getNamespaceFromToken } from '@/hooks/useOwnerSettingsAccess'
import { useOptionalAppContext } from '@/lib/app-context'
import { useDelayedFlag } from '@/hooks/useDelayedFlag'
import { SelectControl } from '@/components/ui/select-control'
import { CollapseIcon, ExpandIcon, FolderPlusIcon, SidebarIcon } from '@/components/icons'
import { getFriendlyFolderName, isWindowsPath } from '@/utils/path'
import {
    computeAutoCandidates,
    computeParentPath,
    directoryCacheKey,
    DRIVES_VIEW,
    entryPath,
    isWithinWorkspaceRoots,
    normalizeMachinePath,
    resolveBrowserTarget,
} from './folderBrowserModel'
import {
    DirectoryListError,
    machineDirectoryQueryOptions,
    prefetchDirectory,
    useDirectoryListing,
    useGitRootStatus,
    useWindowsDrives,
} from './folderBrowserQueries'
import { FolderList, GitBadge, useFolderListingIndex, type NewFolderState } from './FolderList'
import { FolderSidebar, HALF_SIDEBAR_RECENT, MAX_SIDEBAR_RECENT, type RecentProject } from './FolderSidebar'
import { PathBar, refreshAfterCreate } from './PathBar'

export type FolderBrowserTarget = { machineId: string; path: string; isGitRepo: boolean | null; confirmedAt: number }

export type FolderBrowserProps = {
    api: ApiClient
    machines: Machine[]
    machineId: string | null
    targetPath: string
    routeDirectory?: string
    autoCandidates: { recentPaths: string[]; recentProjectPaths: string[] }
    recentProjects: RecentProject[]
    knownPaths: readonly string[]
    disabled: boolean
    layout: 'half' | 'expanded'
    onLayoutChange: (layout: 'half' | 'expanded') => void
    onTargetChange: (target: FolderBrowserTarget | null, pending?: { machineId: string; path: string }) => void
    onMachineChange: (machineId: string, path?: string) => void
    mobileStartBar?: ReactNode
}

export const SHOW_HIDDEN_STORAGE_KEY = 'hapi:workspaceBrowserShowHidden'
const MOBILE_QUERY = '(max-width: 639px)'
const COARSE_QUERY = '(pointer: coarse)'
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'
const HALF_HEIGHT = 'clamp(360px, 48dvh, 460px)'
const MOBILE_HALF_HEIGHT = 'clamp(300px, 46dvh, 420px)'
const EXPANDED_HEIGHT = `max(${HALF_HEIGHT}, calc(var(--app-viewport-height, 100dvh) - 248px))`
const SIDEBAR_WIDTH = 214
const SKIPPABLE_CODES = new Set<DirectoryListError['code']>(['ENOENT', 'OUTSIDE_ROOTS', 'NOT_DIRECTORY'])
const CLOSED_NEW_FOLDER: NewFolderState = { open: false, busy: false, error: null }
const NO_ROOTS: readonly string[] = []
const MAX_PENDING_ECHOES = 16
const FOOTER_BUSY_DELAY_MS = 120
const TRANSITION_CLASSES = 'duration-[220ms] ease-[cubic-bezier(.2,.8,.2,1)] motion-reduce:transition-none'

type DocumentWithViewTransition = Document & { startViewTransition?: (update: () => void) => unknown }

type NavState = {
    machineId: string | null
    currentDir: string | null
    selectedPath: string | null
    interacted: boolean
    blockedError: DirectoryListError | null
    carriedTarget?: FolderBrowserTarget
}

function inertOutside(element: HTMLElement): HTMLElement[] {
    const changed: HTMLElement[] = []
    let node: HTMLElement = element
    while (node !== document.body && node.parentElement) {
        for (const sibling of Array.from(node.parentElement.children)) {
            if (sibling === node || !(sibling instanceof HTMLElement) || sibling.hasAttribute('inert')) continue
            sibling.setAttribute('inert', '')
            changed.push(sibling)
        }
        node = node.parentElement
    }
    return changed
}

function readShowHidden(): boolean {
    try {
        return localStorage.getItem(SHOW_HIDDEN_STORAGE_KEY) === '1'
    } catch {
        return false
    }
}

function mediaMatches(query: string): boolean {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches
}

function useMediaQuery(query: string): boolean {
    const subscribe = useCallback((onChange: () => void) => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
        const list = window.matchMedia(query)
        list.addEventListener?.('change', onChange)
        return () => list.removeEventListener?.('change', onChange)
    }, [query])
    return useSyncExternalStore(subscribe, () => mediaMatches(query), () => false)
}

function supportsViewTransitions(): boolean {
    return typeof document !== 'undefined'
        && typeof (document as DocumentWithViewTransition).startViewTransition === 'function'
}

function runViewTransition(update: () => void) {
    const doc = document as DocumentWithViewTransition
    if (typeof doc.startViewTransition === 'function' && !mediaMatches(REDUCED_MOTION_QUERY)) {
        doc.startViewTransition(() => flushSync(update))
        return
    }
    update()
}

function PinGlyph(props: { className?: string; testId?: string }) {
    return (
        <svg data-testid={props.testId} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="M12 21s-6.5-5.6-6.5-11a6.5 6.5 0 0 1 13 0c0 5.4-6.5 11-6.5 11z" />
            <circle cx="12" cy="10" r="2.25" />
        </svg>
    )
}

function ToolbarButton(props: {
    label: string
    testId: string
    onClick: () => void
    disabled?: boolean
    pressed?: boolean
    expanded?: boolean
    controls?: string
    coarse?: boolean
    buttonRef?: Ref<HTMLButtonElement>
    children: ReactNode
}) {
    return (
        <button
            ref={props.buttonRef}
            type="button"
            data-testid={props.testId}
            aria-label={props.label}
            title={props.label}
            aria-pressed={props.pressed}
            aria-expanded={props.expanded}
            aria-controls={props.controls}
            onClick={props.onClick}
            disabled={props.disabled}
            className={`flex ${props.coarse ? 'h-11 w-11' : 'h-8 w-8'} shrink-0 items-center justify-center rounded-lg transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]/40 disabled:opacity-40 ${
                props.pressed ? 'bg-[var(--app-subtle-bg)] text-[var(--app-fg)]' : 'text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
            }`}
        >
            {props.children}
        </button>
    )
}

export function FolderBrowser(props: FolderBrowserProps) {
    const {
        api, machines, machineId, targetPath, routeDirectory, autoCandidates, recentProjects, knownPaths, disabled,
        layout, onLayoutChange, onTargetChange, onMachineChange, mobileStartBar,
    } = props
    const { t } = useTranslation()
    const queryClient = useQueryClient()
    const isMobile = useMediaQuery(MOBILE_QUERY)
    const coarsePointer = useMediaQuery(COARSE_QUERY)
    const cssTransitions = !supportsViewTransitions()
    const sidebarId = useId()
    const listRef = useRef<HTMLDivElement>(null)
    const createRequestRef = useRef(0)
    const sidebarToggleRef = useRef<HTMLButtonElement>(null)
    const layoutToggleRef = useRef<HTMLButtonElement>(null)
    const rootRef = useRef<HTMLDivElement>(null)

    const machine = machineId ? machines.find((candidate) => candidate.id === machineId) ?? null : null
    const activeMachineId = machine?.id ?? null
    const homeDir = machine?.metadata?.homeDir?.trim() || null
    const workspaceRoots = machine?.metadata?.workspaceRoots ?? NO_ROOTS
    const isWindowsMachine = machine?.metadata?.platform
        ? machine.metadata.platform === 'win32'
        : Boolean(homeDir && isWindowsPath(homeDir)) || workspaceRoots.some(isWindowsPath) || autoCandidates.recentPaths.some(isWindowsPath)
    const platform = machine?.metadata?.platform ?? (isWindowsMachine ? 'win32' : undefined)

    const [showHidden, setShowHidden] = useState(readShowHidden)
    const [sidebarOpen, setSidebarOpen] = useState(false)
    const [drawerOpen, setDrawerOpen] = useState(false)
    const [routeActive, setRouteActive] = useState(true)
    const [editing, setEditing] = useState(false)
    const [newFolder, setNewFolder] = useState<NewFolderState>(CLOSED_NEW_FOLDER)
    const [pendingNav, setPendingNav] = useState<{ machineId: string; path: string } | null>(null)
    const [nav, setNav] = useState<NavState>({ machineId: activeMachineId, currentDir: null, selectedPath: null, interacted: false, blockedError: null })
    if (nav.machineId !== activeMachineId) {
        const pending = pendingNav && pendingNav.machineId === activeMachineId ? pendingNav.path : null
        if (pendingNav) setPendingNav(null)
        if (nav.machineId !== null && routeActive) setRouteActive(false)
        setNav({ machineId: activeMachineId, currentDir: pending, selectedPath: null, interacted: pending !== null, blockedError: null })
    }
    const sameMachine = nav.machineId === activeMachineId
    const currentDir = sameMachine ? nav.currentDir : null
    const selectedPath = sameMachine ? nav.selectedPath : null

    const blockedError = sameMachine ? nav.blockedError : null
    const listingPath = blockedError ? null : currentDir
    const listing = useDirectoryListing(api, activeMachineId, listingPath, showHidden, platform)
    const listingSucceeded = Boolean(activeMachineId && listingPath && listing.status === 'success')
    const listingPending = Boolean(activeMachineId && listingPath && (listing.status === 'pending' || listing.isPlaceholder))
    const listError = blockedError ?? listing.error
    const [listedDir, setListedDir] = useState<string | null>(null)
    if (!listing.isPlaceholder && listedDir !== currentDir) setListedDir(currentDir)
    const entriesDir = listing.isPlaceholder ? listedDir : currentDir

    const { drives, drivesViewSupported } = useWindowsDrives({
        api,
        machine,
        isWindowsMachine,
        knownPaths,
        enabled: machine !== null,
    })

    // Shared machines give each person a folder named after their namespace; it is the default start.
    const appToken = useOptionalAppContext()?.token
    const personalFolderName = useMemo(() => appToken ? getNamespaceFromToken(appToken) : null, [appToken])
    const candidates = useMemo(() => computeAutoCandidates({
        routeDirectory: routeActive ? routeDirectory : undefined,
        recentPaths: autoCandidates.recentPaths,
        recentProjectPaths: autoCandidates.recentProjectPaths,
        workspaceRoots,
        homeDir,
        isWindowsMachine,
        personalFolderName,
    }), [routeActive, routeDirectory, autoCandidates.recentPaths, autoCandidates.recentProjectPaths, workspaceRoots, homeDir, isWindowsMachine, personalFolderName])
    const firstCandidateKey = candidates[0] ? directoryCacheKey(candidates[0].path, platform) : ''

    const resolveInitialLocation = useEffectEvent(async (isCancelled: () => boolean) => {
        const owner = activeMachineId
        if (!owner) return
        const settle = (path: string, error: DirectoryListError | null) => setNav((state) => state.machineId === owner && !state.interacted
            ? { ...state, currentDir: path, selectedPath: null, blockedError: error }
            : state)
        for (let index = 0; index < candidates.length; index++) {
            const candidate = candidates[index]!
            try {
                await queryClient.fetchQuery(machineDirectoryQueryOptions(api, owner, candidate.path, showHidden, platform))
                if (!isCancelled()) settle(candidate.path, null)
                return
            } catch (error) {
                if (isCancelled()) return
                const skippable = !candidate.explicit && index < candidates.length - 1
                    && error instanceof DirectoryListError && SKIPPABLE_CODES.has(error.code)
                if (skippable) continue
                settle(candidate.path, error instanceof DirectoryListError ? error : new DirectoryListError(String(error)))
                return
            }
        }
    })

    useEffect(() => {
        if (!activeMachineId || nav.interacted || nav.machineId !== activeMachineId) return
        let cancelled = false
        void resolveInitialLocation(() => cancelled)
        return () => {
            cancelled = true
        }
    }, [activeMachineId, firstCandidateKey, nav.interacted, nav.machineId])

    const dismissNewFolder = useCallback(() => {
        createRequestRef.current++
        setNewFolder(CLOSED_NEW_FOLDER)
    }, [])

    useEffect(() => {
        dismissNewFolder()
        setEditing(false)
    }, [activeMachineId, dismissNewFolder])

    useEffect(() => {
        setDrawerOpen(false)
    }, [isMobile])

    const focusList = () => listRef.current?.focus({ preventScroll: true })

    const canNavigateTo = useCallback((path: string) => path === DRIVES_VIEW
        ? workspaceRoots.length === 0
        : isWithinWorkspaceRoots(path, workspaceRoots, platform), [platform, workspaceRoots])

    const parentDir = computeParentPath({ currentDir, workspaceRoots, isWindowsMachine, drivesViewSupported })
    const listSettled = Boolean(currentDir && listingSucceeded && !listing.isPlaceholder && !listing.error)

    useEffect(() => {
        if (!activeMachineId || !listSettled || !parentDir) return
        void prefetchDirectory(queryClient, api, activeMachineId, parentDir, showHidden, platform)
    }, [activeMachineId, api, listSettled, parentDir, platform, queryClient, showHidden])

    const listingIndex = useFolderListingIndex(listing.entries, entriesDir, platform)
    const selectedIndex = listSettled && selectedPath
        ? listingIndex.indexByKey.get(directoryCacheKey(selectedPath, platform))
        : undefined
    const selectedEntry = selectedIndex === undefined ? undefined : listingIndex.items[selectedIndex]

    useEffect(() => {
        if (!listSettled || !selectedPath || selectedEntry) return
        setNav((state) => state.selectedPath === selectedPath ? { ...state, selectedPath: null } : state)
    }, [listSettled, selectedEntry, selectedPath])

    const disprovedTarget = Boolean(listError && listError.code !== 'OTHER')
    const carriedTarget = sameMachine && !disprovedTarget ? nav.carriedTarget : undefined
    useEffect(() => {
        if (!disprovedTarget || !nav.carriedTarget) return
        setNav((state) => state.carriedTarget === nav.carriedTarget ? { ...state, carriedTarget: undefined } : state)
    }, [disprovedTarget, nav.carriedTarget])
    const rawTarget = activeMachineId
        ? resolveBrowserTarget({
            currentDir: listSettled ? currentDir : carriedTarget?.path ?? null,
            selectedPath: selectedEntry ? selectedPath : null,
            homeDir,
        })
        : null
    const target = rawTarget && isWithinWorkspaceRoots(rawTarget, workspaceRoots, platform) ? rawTarget : null
    const pendingFolder = activeMachineId && currentDir && !listSettled && !listError
        ? resolveBrowserTarget({ currentDir, selectedPath: null, homeDir })
        : null
    const pendingTarget = !target && pendingFolder && isWithinWorkspaceRoots(pendingFolder, workspaceRoots, platform) ? pendingFolder : null
    const shownTarget = target ?? pendingTarget
    const resolvingInitial = Boolean(activeMachineId && !currentDir && !listError)
    const footerBusy = useDelayedFlag(pendingTarget !== null || resolvingInitial, FOOTER_BUSY_DELAY_MS)
    const targetIsSelection = target !== null && selectedEntry !== undefined && target === selectedPath

    const matchingCarry = target && carriedTarget
        && directoryCacheKey(target, platform) === directoryCacheKey(carriedTarget.path, platform)
        ? carriedTarget : undefined
    const confirmedAt = Math.max(listSettled ? listing.dataUpdatedAt : 0, matchingCarry?.confirmedAt ?? 0)
    const gitParent = target && !targetIsSelection
        ? computeParentPath({ currentDir: target, workspaceRoots, isWindowsMachine, drivesViewSupported })
        : null
    const isGitRepo = useGitRootStatus({
        api,
        machineId: activeMachineId,
        platform,
        targetPath: target,
        parentPath: gitParent && gitParent !== DRIVES_VIEW ? gitParent : null,
        knownFlag: targetIsSelection ? selectedEntry?.isGitRepo : !listSettled ? matchingCarry?.isGitRepo : undefined,
        includeHidden: showHidden,
    })

    const navigateTo = useCallback((path: string, select: string | null = null) => {
        if (!canNavigateTo(path)) return
        const pathKey = directoryCacheKey(path, platform)
        const carriedTarget = activeMachineId && target && pathKey === directoryCacheKey(target, platform)
            ? { machineId: activeMachineId, path, isGitRepo, confirmedAt }
            : undefined
        dismissNewFolder()
        setNav((state) => ({ ...state, currentDir: path, selectedPath: select, interacted: true, blockedError: null, carriedTarget }))
        setEditing(false)
    }, [activeMachineId, canNavigateTo, confirmedAt, dismissNewFolder, isGitRepo, platform, target])

    const footerLoading = pendingTarget !== null || resolvingInitial
    const liveVisual = { linked: target !== null, git: target !== null && isGitRepo === true }
    const [settledVisual, setSettledVisual] = useState(liveVisual)
    if (!footerLoading && (settledVisual.linked !== liveVisual.linked || settledVisual.git !== liveVisual.git)) {
        setSettledVisual(liveVisual)
    }

    const lastReportRef = useRef<string | null>(null)
    const lastReportedPathRef = useRef('')
    const pendingEchoesRef = useRef<string[]>([])
    const reportTarget = useEffectEvent(onTargetChange)
    useEffect(() => {
        const value = target && activeMachineId ? { machineId: activeMachineId, path: target, isGitRepo, confirmedAt } : null
        const pending = activeMachineId && pendingTarget ? { machineId: activeMachineId, path: pendingTarget } : undefined
        const signature = value
            ? `${value.machineId}\n${value.path}\n${String(value.isGitRepo)}\n${value.confirmedAt}`
            : pending ? `${pending.machineId}\n${pending.path}` : ''
        if (signature === lastReportRef.current) return
        lastReportRef.current = signature
        const pathKey = value ? `${value.machineId}\n${directoryCacheKey(value.path, platform)}` : ''
        if (pathKey !== lastReportedPathRef.current) {
            lastReportedPathRef.current = pathKey
            if (pathKey) pendingEchoesRef.current = [...pendingEchoesRef.current.slice(-(MAX_PENDING_ECHOES - 1)), pathKey]
        }
        if (pending) reportTarget(value, pending)
        else reportTarget(value)
    }, [activeMachineId, confirmedAt, isGitRepo, pendingTarget, platform, target])

    const initialTargetPathRef = useRef(targetPath)
    const followTargetPath = useEffectEvent((path: string) => {
        if (!activeMachineId) return
        if (routeDirectory && routeActive && !currentDir && path === initialTargetPathRef.current) return
        const normalized = normalizeMachinePath(path, platform)
        const key = `${activeMachineId}\n${directoryCacheKey(normalized, platform)}`
        if (target && key === `${activeMachineId}\n${directoryCacheKey(target, platform)}`) {
            pendingEchoesRef.current = []
            return
        }
        const echoIndex = pendingEchoesRef.current.lastIndexOf(key)
        if (echoIndex >= 0) {
            pendingEchoesRef.current = pendingEchoesRef.current.slice(echoIndex + 1)
            return
        }
        pendingEchoesRef.current = []
        navigateTo(normalized)
    })
    useEffect(() => {
        if (targetPath.trim()) followTargetPath(targetPath.trim())
    }, [targetPath])

    const selectPath = useCallback((path: string | null) => {
        setNav((state) => ({ ...state, selectedPath: path, interacted: true }))
        if (path && activeMachineId) void prefetchDirectory(queryClient, api, activeMachineId, path, showHidden, platform)
    }, [activeMachineId, api, platform, queryClient, showHidden])

    const prefetch = useCallback((path: string) => {
        if (activeMachineId) void prefetchDirectory(queryClient, api, activeMachineId, path, showHidden, platform)
    }, [activeMachineId, api, platform, queryClient, showHidden])

    const goBack = useCallback(() => {
        if (!currentDir || !parentDir) return
        navigateTo(parentDir, currentDir === DRIVES_VIEW ? null : currentDir)
    }, [currentDir, navigateTo, parentDir])

    const changeMachine = useCallback((id: string, path?: string) => {
        // An explicit machine choice drops the deep-linked folder: it belongs to
        // the machine the link named, not to the one picked now.
        setRouteActive(false)
        const next = machines.find((candidate) => candidate.id === id)
        const nextPlatform = next?.metadata?.platform
        const nextPath = path ? normalizeMachinePath(path, nextPlatform) : undefined
        if (nextPath && isWithinWorkspaceRoots(nextPath, next?.metadata?.workspaceRoots ?? NO_ROOTS, nextPlatform)) {
            setPendingNav({ machineId: id, path: nextPath })
            onMachineChange(id, path)
            return
        }
        onMachineChange(id)
    }, [machines, onMachineChange])

    const canCreateFolder = Boolean(activeMachineId && currentDir && currentDir !== DRIVES_VIEW && !listError && !disabled)

    const createFolder = async (rawName: string) => {
        if (!activeMachineId || !currentDir || currentDir === DRIVES_VIEW || newFolder.busy) return
        const name = rawName.trim()
        if (!name || /[\\/]/.test(name) || name === '.' || name === '..') {
            setNewFolder({ open: true, busy: false, error: t('newSession.createFolderFailed') })
            return
        }
        const owner = activeMachineId
        const directory = currentDir
        const created = entryPath(directory, name, platform)
        const request = ++createRequestRef.current
        setNewFolder({ open: true, busy: true, error: null })
        try {
            const result = await api.createMachineDirectory(owner, created)
            if (!result.success) {
                if (request === createRequestRef.current) setNewFolder({ open: true, busy: false, error: result.error })
                return
            }
            await refreshAfterCreate(queryClient, owner, created, platform)
            if (request !== createRequestRef.current) return
            if (name.startsWith('.') && !showHidden) setHiddenPreference(true)
            setNewFolder(CLOSED_NEW_FOLDER)
            setNav((state) => state.machineId === owner && state.currentDir === directory
                ? { ...state, selectedPath: created, interacted: true }
                : state)
            focusList()
        } catch (error) {
            if (request === createRequestRef.current) {
                setNewFolder({ open: true, busy: false, error: apiErrorMessage(error, t('newSession.createFolderFailed')) })
            }
        }
    }

    const openNewFolder = () => {
        if (!canCreateFolder) return
        setEditing(false)
        setNewFolder({ open: true, busy: false, error: null })
    }

    const cancelNewFolder = () => {
        dismissNewFolder()
        focusList()
    }

    const toggleHidden = () => setHiddenPreference(!showHidden)
    function setHiddenPreference(next: boolean) {
        setShowHidden(next)
        try {
            localStorage.setItem(SHOW_HIDDEN_STORAGE_KEY, next ? '1' : '0')
        } catch {
            // ignore storage failures
        }
    }

    const refresh = () => {
        if (!activeMachineId || !currentDir) return
        void queryClient.invalidateQueries({
            queryKey: machineDirectoryQueryOptions(api, activeMachineId, currentDir, showHidden, platform).queryKey,
        })
    }

    const changeLayout = (next: 'half' | 'expanded') => runViewTransition(() => onLayoutChange(next))
    const toggleSidebar = () => {
        if (isMobile) setDrawerOpen(true)
        else setSidebarOpen((open) => !open)
    }
    const closeDrawer = () => setDrawerOpen(false)
    const sidebarVisible = isMobile ? drawerOpen : sidebarOpen

    const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing) return
        if (event.key === 'Escape') {
            if (isMobile && drawerOpen) return
            if (editing) {
                setEditing(false)
                focusList()
            } else if (newFolder.open) {
                if (!newFolder.busy) cancelNewFolder()
            } else if (layout === 'expanded') {
                changeLayout('half')
            } else {
                return
            }
            event.preventDefault()
            event.stopPropagation()
            return
        }
        if (editing || disabled || !activeMachineId) return
        const typing = (event.target as Element).closest?.('input, textarea, select, [contenteditable="true"]')
        const slash = event.key === '/' && !typing && !event.ctrlKey && !event.metaKey && !event.altKey
        const ctrlL = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'l'
        if (slash || ctrlL) {
            event.preventDefault()
            event.stopPropagation()
            dismissNewFolder()
            setEditing(true)
        }
    }

    // A machine that disappears releases the full-screen phone overlay, so the
    // page behind it never stays inert.
    const mobileOverlay = isMobile && layout === 'expanded' && machine !== null
    const overlayWasOpenRef = useRef(false)
    useLayoutEffect(() => {
        const overlay = rootRef.current
        if (!mobileOverlay || !overlay) {
            if (overlayWasOpenRef.current) {
                overlayWasOpenRef.current = false
                layoutToggleRef.current?.focus({ preventScroll: true })
            }
            return
        }
        overlayWasOpenRef.current = true
        const changed = inertOutside(overlay)
        sidebarToggleRef.current?.focus({ preventScroll: true })
        return () => {
            for (const element of changed) element.removeAttribute('inert')
        }
    }, [mobileOverlay])
    const desktopSidebarOpen = !isMobile && sidebarOpen
    const cardStyle: CSSProperties = {
        viewTransitionName: 'folder-browser',
        height: mobileOverlay ? undefined : isMobile ? MOBILE_HALF_HEIGHT : layout === 'expanded' ? EXPANDED_HEIGHT : HALF_HEIGHT,
    }
    const cardClass = mobileOverlay
        ? 'fixed inset-0 z-40 flex flex-col bg-[var(--app-bg)] pt-[env(safe-area-inset-top)]'
        : `relative flex flex-col rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-sm ${cssTransitions ? `transition-[height] ${TRANSITION_CLASSES}` : ''}`

    if (!machine) {
        return (
            <div
                data-testid="folder-browser"
                data-layout={layout}
                data-mobile={String(isMobile)}
                className="flex items-center justify-center rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] px-6 text-center text-sm text-[var(--app-hint)]"
                style={{ height: isMobile ? MOBILE_HALF_HEIGHT : HALF_HEIGHT }}
            >
                {machines.length === 0 ? t('misc.noMachines') : (
                    // The selected runner is offline (or none is chosen yet):
                    // offer the online ones instead of a dead end.
                    // The page states why (newSession.machineUnavailable).
                    <div className="flex flex-col items-center gap-3">
                        <SelectControl
                            data-testid="folder-browser-machine-fallback"
                            aria-label={t('newSession.machine')}
                            value=""
                            disabled={disabled}
                            onChange={(event) => {
                                if (event.target.value) changeMachine(event.target.value)
                            }}
                            containerClassName="w-48"
                            className="h-9 truncate rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] pl-2.5 text-xs text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]/40"
                        >
                            <option value="" disabled>{t('newSession.machine')}</option>
                            {machines.map((candidate) => (
                                <option key={candidate.id} value={candidate.id}>{getMachineTitle(candidate)}</option>
                            ))}
                        </SelectControl>
                    </div>
                )}
            </div>
        )
    }

    const folderName = currentDir === DRIVES_VIEW
        ? t('newSession.shortcuts.thisPc')
        : currentDir ? getFriendlyFolderName(currentDir) || currentDir : ''

    const sidebar = (
        <FolderSidebar
            machines={machines}
            machineId={machine.id}
            homeDir={homeDir}
            workspaceRoots={workspaceRoots}
            drives={drives}
            recentProjects={recentProjects}
            currentDir={currentDir}
            platform={platform}
            showHidden={showHidden}
            refreshing={listing.isFetching}
            coarse={coarsePointer}
            showMachines={isMobile}
            recentLimit={!isMobile && layout === 'half' ? HALF_SIDEBAR_RECENT : MAX_SIDEBAR_RECENT}
            onNavigate={(path) => {
                navigateTo(normalizeMachinePath(path, platform))
                closeDrawer()
            }}
            onOpenRecent={(id, path) => {
                changeMachine(id, path)
                closeDrawer()
            }}
            onSelectMachine={(id) => {
                changeMachine(id)
                closeDrawer()
            }}
            onToggleHidden={toggleHidden}
            onRefresh={refresh}
        />
    )

    const showBusy = footerBusy && footerLoading
    const footerVisual = footerLoading && !showBusy ? settledVisual : liveVisual
    const targetLine = (
        <div className="flex min-w-0 flex-1 items-center gap-2" aria-busy={showBusy || undefined}>
            <PinGlyph
                testId="folder-browser-target-pin"
                className={`h-3.5 w-3.5 shrink-0 transition-colors duration-150 ${footerVisual.linked ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)]'}`}
            />
            {shownTarget ? (
                <>
                    {isMobile ? null : <span className="shrink-0 text-[var(--app-hint)]">{t('newSession.browser.startHereLabel')}</span>}
                    <span
                        data-testid="folder-browser-target"
                        dir="rtl"
                        title={shownTarget}
                        aria-busy={showBusy || undefined}
                        className={`min-w-0 truncate text-left font-mono text-[12px] font-medium transition-opacity duration-150 motion-reduce:transition-none ${
                            showBusy ? 'text-[var(--app-hint)] opacity-70' : 'text-[var(--app-fg)]'
                        }`}
                    >
                        <bdi>{shownTarget}</bdi>
                    </span>
                </>
            ) : resolvingInitial ? (
                <span data-testid="folder-browser-target" aria-busy={showBusy || undefined} className="min-w-0 flex-1" />
            ) : (
                <span data-testid="folder-browser-target" className="min-w-0 truncate text-[var(--app-hint)]">
                    {t('newSession.browser.noTarget')}
                </span>
            )}
            <span data-testid="folder-browser-target-slot" className="flex w-10 shrink-0 items-center">
                {showBusy ? (
                    <span
                        data-testid="folder-browser-target-pending"
                        aria-hidden="true"
                        className="h-1 w-4 animate-pulse rounded-full bg-[var(--app-link)]/40 motion-reduce:animate-none"
                    />
                ) : footerVisual.git ? <GitBadge /> : null}
            </span>
        </div>
    )

    return (
        <div
            ref={rootRef}
            data-testid="folder-browser"
            data-layout={layout}
            data-mobile={String(isMobile)}
            onKeyDown={handleKeyDown}
            className={cardClass}
            style={cardStyle}
        >
            <div inert={disabled || undefined} className={`flex ${coarsePointer ? 'h-14' : 'h-12'} shrink-0 items-center gap-1.5 border-b border-[var(--app-divider)] px-2`}>
                <ToolbarButton
                    testId="folder-browser-sidebar-toggle"
                    buttonRef={sidebarToggleRef}
                    coarse={coarsePointer}
                    label={sidebarVisible ? t('newSession.browser.hideSidebar') : t('newSession.browser.showSidebar')}
                    pressed={sidebarVisible}
                    expanded={sidebarVisible}
                    controls={isMobile ? undefined : sidebarId}
                    onClick={toggleSidebar}
                >
                    <SidebarIcon className="h-4 w-4" />
                </ToolbarButton>
                {machines.length > 1 && !isMobile ? (
                    <SelectControl
                        data-testid="folder-browser-machine"
                        aria-label={t('newSession.machine')}
                        value={machine.id}
                        onChange={(event) => changeMachine(event.target.value)}
                        containerClassName="w-36 shrink-0"
                        className={`${coarsePointer ? 'h-11' : 'h-8'} truncate rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] pl-2.5 text-xs text-[var(--app-fg)] transition-colors hover:border-[var(--app-hint)]/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]/40`}
                    >
                        {machines.map((candidate) => (
                            <option key={candidate.id} value={candidate.id}>{getMachineTitle(candidate)}</option>
                        ))}
                    </SelectControl>
                ) : null}
                <PathBar
                    key={machine.id}
                    api={api}
                    machineId={machine.id}
                    platform={platform}
                    homeDir={homeDir}
                    workspaceRoots={workspaceRoots}
                    isWindowsMachine={isWindowsMachine}
                    drivesViewSupported={drivesViewSupported}
                    currentDir={currentDir}
                    entries={listing.freshEntries}
                    listingIsPlaceholder={listing.isPlaceholder || listingPending}
                    listError={listError?.message ?? null}
                    recentPaths={autoCandidates.recentPaths}
                    knownPaths={knownPaths}
                    showHidden={showHidden}
                    editing={editing}
                    compact={isMobile}
                    coarse={coarsePointer}
                    disabled={disabled}
                    onEditingChange={(next) => {
                        if (next) dismissNewFolder()
                        setEditing(next)
                    }}
                    onNavigate={(path) => {
                        navigateTo(path)
                        focusList()
                    }}
                />
                <ToolbarButton
                    testId="folder-browser-new-folder"
                    coarse={coarsePointer}
                    label={t('newSession.browser.newFolder')}
                    pressed={newFolder.open}
                    disabled={!canCreateFolder}
                    onClick={() => newFolder.open ? cancelNewFolder() : openNewFolder()}
                >
                    <FolderPlusIcon className="h-4 w-4" />
                </ToolbarButton>
                <button
                    type="button"
                    ref={layoutToggleRef}
                    data-testid="folder-browser-layout-toggle"
                    aria-label={layout === 'expanded' ? t('newSession.browser.collapse') : t('newSession.browser.expand')}
                    onClick={() => changeLayout(layout === 'expanded' ? 'half' : 'expanded')}
                    className={`flex ${coarsePointer ? 'h-11 min-w-11' : 'h-8'} shrink-0 items-center justify-center gap-1.5 rounded-lg text-[var(--app-hint)] transition-colors duration-150 hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]/40 ${
                        isMobile ? (coarsePointer ? 'w-11' : 'w-8') : 'border border-[var(--app-border)] px-2.5 text-xs'
                    }`}
                >
                    {layout === 'expanded' ? <CollapseIcon className="h-3.5 w-3.5" /> : <ExpandIcon className="h-3.5 w-3.5" />}
                    {isMobile ? null : <span>{layout === 'expanded' ? t('newSession.browser.collapse') : t('newSession.browser.expand')}</span>}
                </button>
            </div>

            <div
                inert={disabled || undefined}
                className={`grid min-h-0 flex-1 overflow-hidden transition-[grid-template-columns] ${TRANSITION_CLASSES}`}
                style={{ gridTemplateColumns: `${desktopSidebarOpen ? SIDEBAR_WIDTH : 0}px minmax(0, 1fr)` }}
            >
                <div
                    id={sidebarId}
                    inert={!desktopSidebarOpen || undefined}
                    className="min-w-0 overflow-hidden bg-[var(--app-subtle-bg)]/50 shadow-[inset_-1px_0_0_var(--app-divider)]"
                >
                    {desktopSidebarOpen ? <div className="h-full" style={{ width: SIDEBAR_WIDTH }}>{sidebar}</div> : null}
                </div>
                <div className="flex min-h-0 min-w-0 flex-col">
                    <FolderList
                        listingIndex={listingIndex}
                        directory={entriesDir}
                        platform={platform}
                        folderName={folderName}
                        selectedPath={selectedPath}
                        isLoading={listingPending || (!currentDir && !listError)}
                        isPlaceholder={listing.isPlaceholder}
                        error={listError}
                        coarsePointer={coarsePointer}
                        showHeader={layout === 'expanded' && !isMobile}
                        showNewFolderRow={layout === 'expanded'}
                        canCreateFolder={canCreateFolder}
                        newFolder={newFolder}
                        disabled={disabled}
                        listRef={listRef}
                        onSelect={selectPath}
                        onEnter={navigateTo}
                        onBack={goBack}
                        onPrefetch={prefetch}
                        onRetry={() => {
                            if (blockedError) setNav((state) => ({ ...state, blockedError: null }))
                            else void listing.refetch()
                        }}
                        onOpenNewFolder={openNewFolder}
                        onCancelNewFolder={cancelNewFolder}
                        onCreateFolder={(name) => void createFolder(name)}
                    />
                </div>
            </div>

            {mobileOverlay ? (
                <div className="shrink-0 border-t border-[var(--app-divider)] px-4 pb-[max(12px,env(safe-area-inset-bottom))] pt-2.5">
                    <div data-testid="folder-browser-footer" className="mb-2.5 flex h-5 items-center text-xs">{targetLine}</div>
                    {mobileStartBar}
                </div>
            ) : (
                <div data-testid="folder-browser-footer" className="flex h-10 shrink-0 items-center gap-3 rounded-b-xl border-t border-[var(--app-divider)] px-3.5 text-xs">
                    {targetLine}
                </div>
            )}

            <DialogPrimitive.Root open={isMobile && drawerOpen} onOpenChange={setDrawerOpen}>
                <DialogPrimitive.Portal>
                    <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40" />
                    <DialogPrimitive.Content
                        aria-describedby={undefined}
                        onEscapeKeyDown={(event) => {
                            if (editing) {
                                event.preventDefault()
                                setEditing(false)
                            } else if (newFolder.open) {
                                event.preventDefault()
                                if (!newFolder.busy) dismissNewFolder()
                            }
                        }}
                        onCloseAutoFocus={(event) => {
                            event.preventDefault()
                            sidebarToggleRef.current?.focus({ preventScroll: true })
                        }}
                        className="fixed inset-y-0 left-0 z-50 flex w-[min(272px,80vw)] flex-col bg-[var(--app-bg)] pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] shadow-2xl outline-none"
                    >
                        <DialogPrimitive.Title className="sr-only">{t('newSession.browser.showSidebar')}</DialogPrimitive.Title>
                        {isMobile && drawerOpen ? sidebar : null}
                    </DialogPrimitive.Content>
                </DialogPrimitive.Portal>
            </DialogPrimitive.Root>
        </div>
    )
}
