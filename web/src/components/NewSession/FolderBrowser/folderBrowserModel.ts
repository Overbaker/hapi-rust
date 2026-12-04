import { getMachineTitle } from '@/hooks/useMachineLabels'
import type { Machine, MachineDirectoryEntry } from '@/types/api'
import {
    getFriendlyFolderName,
    getParentDisplayPath,
    joinMachinePath,
    parsePathBreadcrumbs,
    rankPathSuggestions,
    resolveUserPathInput,
    sanitizeUserPathInput,
    splitPathForCompletion,
} from '@/utils/path'

export const DRIVES_VIEW = '__drives__'
const UNC_PREFIX = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/

function usesWindowsPaths(path: string, platform?: string): boolean {
    if (platform) return platform === 'win32'
    return UNC_PREFIX.test(path) || /^[A-Za-z]:([\\/]|$)/.test(path)
        || (!path.startsWith('/') && path.includes('\\'))
}

export function normalizeMachinePath(path: string, platform?: string): string {
    if (!path || path === DRIVES_VIEW) return path
    const windows = usesWindowsPaths(path, platform)
    const separator = windows ? '\\' : '/'
    const nativePath = windows ? path.replace(/\//g, '\\') : path
    const unc = windows ? UNC_PREFIX.exec(nativePath) : null
    const drive = windows ? /^[A-Za-z]:(?=\\|$)/.exec(nativePath)?.[0] : undefined
    const root = unc ? '\\\\' + unc[1] + '\\' + unc[2]
        : drive ? drive + separator
            : nativePath.startsWith(separator) ? separator : ''
    const remainder = nativePath.slice(unc?.[0].length ?? drive?.length ?? 0)
    const segments: string[] = []
    for (const segment of remainder.split(separator)) {
        if (!segment || segment === '.') continue
        if (segment !== '..') {
            segments.push(segment)
        } else if (segments.length > 0 && segments[segments.length - 1] !== '..') {
            segments.pop()
        } else if (!root) {
            segments.push(segment)
        }
    }
    const suffix = segments.join(separator)
    return (unc && suffix ? root + separator : root) + suffix || '.'
}

export function directoryCacheKey(path: string, platform?: string): string {
    const normalized = normalizeMachinePath(path, platform)
    return usesWindowsPaths(path, platform) ? normalized.replace(/\\/g, '/').toLowerCase() : normalized
}

export function machineOptionLabel(machine: Machine): string {
    const platform = machine.metadata?.platform
    const os = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform === 'linux' ? 'Linux' : platform
    return os ? `${getMachineTitle(machine)} · ${os}` : getMachineTitle(machine)
}

export function isPathWithinRoot(candidate: string, root: string, platform?: string): boolean {
    const c = directoryCacheKey(candidate, platform)
    const r = directoryCacheKey(root, platform)
    if (!c || !r) return false
    return c === r || c.startsWith(r.endsWith('/') ? r : `${r}/`)
}

export function isWithinWorkspaceRoots(path: string, roots: readonly string[], platform?: string): boolean {
    return !roots.length || roots.some((root) => isPathWithinRoot(path, root, platform))
}

export function isAbsoluteMachinePath(path: string): boolean {
    return /^(\/|~([\\/]|$)|[A-Za-z]:([\\/]|$)|\\\\)/.test(path.trim())
}

export function deriveDriveShortcutsFromPaths(paths: ReadonlyArray<string | undefined | null>): Array<{ label: string; path: string }> {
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

export function isDriveRoot(path: string): boolean {
    return /^[A-Za-z]:[\\/]*$/.test(path)
}

export function isUncShareRoot(path: string): boolean {
    const normalized = normalizeMachinePath(path)
    return UNC_PREFIX.exec(normalized)?.[0] === normalized
}

export function isFilesystemRoot(path: string): boolean {
    const key = directoryCacheKey(path)
    return key === '/' || isDriveRoot(key) || isUncShareRoot(key) || key === DRIVES_VIEW
}

export function isProtectedLocation(path: string, homeDir: string | null): boolean {
    return isFilesystemRoot(path) || (homeDir !== null && directoryCacheKey(path) === directoryCacheKey(homeDir))
}

export function resolveBrowserTarget({
    currentDir,
    selectedPath,
    homeDir,
}: {
    currentDir: string | null
    selectedPath: string | null
    homeDir: string | null
}): string | null {
    if (selectedPath && !isFilesystemRoot(selectedPath)) return selectedPath
    return currentDir && !isProtectedLocation(currentDir, homeDir) ? currentDir : null
}

export function entryPath(currentDir: string, entryName: string, platform?: string): string {
    if (currentDir === DRIVES_VIEW) return sanitizeUserPathInput(entryName)
    if (!currentDir) return entryName
    if (platform && platform !== 'win32') {
        return currentDir.replace(/\/+$/, '') + '/' + entryName
    }
    return joinMachinePath(currentDir, entryName, platform)
}

export function computeBreadcrumbs(currentDir: string | null, workspaceRoots: readonly string[], platform?: string) {
    if (!currentDir || currentDir === DRIVES_VIEW) return []
    const normalized = normalizeMachinePath(currentDir, platform)
    const crumbs = platform && platform !== 'win32' ? parsePosixBreadcrumbs(normalized) : parsePathBreadcrumbs(normalized)
    const activeRoot = workspaceRoots.find((root) => isPathWithinRoot(normalized, root, platform))
    return activeRoot ? crumbs.filter((crumb) => isPathWithinRoot(crumb.path, activeRoot, platform)) : crumbs
}

function parsePosixBreadcrumbs(path: string): Array<{ label: string; path: string }> {
    let ancestor = path.startsWith('/') ? '/' : ''
    const crumbs = ancestor ? [{ label: '/', path: '/' }] : []
    for (const label of path.split('/').filter(Boolean)) {
        ancestor = ancestor ? entryPath(ancestor, label, 'linux') : label
        crumbs.push({ label, path: ancestor })
    }
    return crumbs
}

function parentOfNormalizedPath(path: string, windows: boolean): string | null {
    if (path === '/' || path === '\\' || (windows && (isDriveRoot(path) || isUncShareRoot(path)))) return null
    const separator = windows ? '\\' : '/'
    const lastSeparator = path.lastIndexOf(separator)
    if (lastSeparator < 0) return null
    const parent = path.slice(0, lastSeparator) || separator
    return windows && isDriveRoot(parent) ? parent + separator : parent
}

export function computeParentPath({
    currentDir,
    workspaceRoots,
    isWindowsMachine,
    drivesViewSupported,
}: {
    currentDir: string | null
    workspaceRoots: readonly string[]
    isWindowsMachine: boolean
    drivesViewSupported: boolean
}): string | null {
    if (!currentDir || currentDir === DRIVES_VIEW) return null
    const normalized = normalizeMachinePath(currentDir, isWindowsMachine ? 'win32' : 'linux')
    const parent = parentOfNormalizedPath(normalized, isWindowsMachine)
    if (workspaceRoots.length) {
        const activeRoot = workspaceRoots.find((root) => isPathWithinRoot(normalized, root))
        if (!activeRoot) return null
        return parent && isPathWithinRoot(parent, activeRoot) ? parent : null
    }
    if (isWindowsMachine && drivesViewSupported && isDriveRoot(normalized)) return DRIVES_VIEW
    return parent
}

/**
 * The signed-in person's own folder on a shared machine, named after their namespace:
 * `<workspace root>/shared/<namespace>` (team runner PCs: `D:\AIRPal\shared\adrian.muller`), then
 * `<workspace root>/<namespace>`. Names that are not a single plain path segment are ignored.
 */
export function personalFolderCandidates(
    namespace: string | null | undefined,
    workspaceRoots: readonly string[],
    platform: string,
): string[] {
    const name = namespace?.trim() ?? ''
    if (!name || name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name)) return []
    const separator = platform === 'win32' ? '\\' : '/'
    return workspaceRoots.flatMap((root) => {
        const base = root.endsWith('\\') || root.endsWith('/') ? root.slice(0, -1) : root
        return [`${base}${separator}shared${separator}${name}`, `${base}${separator}${name}`]
    })
}

export function computeAutoCandidates({
    routeDirectory,
    recentPaths,
    recentProjectPaths,
    workspaceRoots,
    homeDir,
    isWindowsMachine,
    personalFolderName,
    platform = isWindowsMachine ? 'win32' : 'linux',
}: {
    routeDirectory?: string | null
    recentPaths: readonly string[]
    recentProjectPaths: readonly string[]
    workspaceRoots: readonly string[]
    homeDir: string | null
    isWindowsMachine: boolean
    /** The signed-in namespace: its folder under a workspace root, when it exists, is the default start. */
    personalFolderName?: string | null
    platform?: string
}): Array<{ path: string; explicit: boolean }> {
    if (routeDirectory) return [{ path: normalizeMachinePath(routeDirectory, platform), explicit: true }]

    // A personal folder that does not exist on this machine is skipped like any other candidate.
    const personal = personalFolderCandidates(personalFolderName, workspaceRoots, platform)

    const recent = [...recentPaths, ...recentProjectPaths]
        .filter((path) => isWithinWorkspaceRoots(path, workspaceRoots, platform))
    const home = homeDir && isWithinWorkspaceRoots(homeDir, workspaceRoots, platform) ? [homeDir] : []
    const fallback = workspaceRoots.length ? [] : [isWindowsMachine ? DRIVES_VIEW : '/']
    const seen = new Set<string>()
    const candidates: Array<{ path: string; explicit: boolean }> = []
    for (const path of [...personal, ...recent, ...workspaceRoots, ...home, ...fallback]) {
        const normalized = normalizeMachinePath(path, platform)
        const key = directoryCacheKey(normalized, platform)
        if (!key || seen.has(key)) continue
        seen.add(key)
        candidates.push({ path: normalized, explicit: false })
    }
    return candidates
}

export type SuggestionRow = {
    key: string
    kind: 'create' | 'verify' | 'use' | 'select'
    path: string
    name: string
    parentDisplay: string
    isGitRepo?: boolean
}

export type CompletionState =
    | { status: 'idle' }
    | { parentDir: string; status: 'loading' }
    | { parentDir: string; status: 'loaded'; entries: readonly MachineDirectoryEntry[] }
    | { parentDir: string; status: 'error'; error: string }

function resolvePosixPathInput(raw: string, homeDir: string | null): string {
    const trimmed = raw.trim()
    const quoted = trimmed.length >= 2 && /^(["'])/.test(trimmed) && trimmed.at(-1) === trimmed[0]
    const input = quoted ? trimmed.slice(1, -1).trim() : trimmed
    if (!homeDir || !/^~(?:\/|$)/.test(input)) return input
    return input === '~' ? homeDir : entryPath(homeDir, input.slice(2), 'linux')
}

function splitPosixPathForCompletion(path: string): { parentDir: string; prefix: string } | null {
    const lastSeparator = path.lastIndexOf('/')
    if (lastSeparator < 0) return null
    return {
        parentDir: path.slice(0, lastSeparator).replace(/\/+$/, '') || '/',
        prefix: path.slice(lastSeparator + 1),
    }
}

function suggestionLabels(path: string, posix: boolean): Pick<SuggestionRow, 'name' | 'parentDisplay'> {
    if (!posix) {
        return { name: getFriendlyFolderName(path), parentDisplay: getParentDisplayPath(path) || path }
    }
    const normalized = normalizeMachinePath(path, 'linux')
    return {
        name: normalized.slice(normalized.lastIndexOf('/') + 1) || normalized,
        parentDisplay: parentOfNormalizedPath(normalized, false) ?? path,
    }
}

export function computeSuggestionRows({
    query,
    machineId,
    currentDir,
    entries,
    dirError,
    listingIsPlaceholder,
    completionState,
    recentPaths,
    knownPaths,
    workspaceRoots,
    homeDir,
    platform,
    showHidden,
    missingTypedPath,
}: {
    query: string
    machineId: string | null
    currentDir: string | null
    entries: readonly MachineDirectoryEntry[]
    dirError?: string | null
    listingIsPlaceholder?: boolean
    completionState: CompletionState
    recentPaths: readonly string[]
    knownPaths: readonly string[]
    workspaceRoots: readonly string[]
    homeDir: string | null
    platform?: string
    showHidden: boolean
    missingTypedPath: string | null
}): SuggestionRow[] {
    const posix = Boolean(platform && platform !== 'win32')
    const separator = posix ? /\// : /[\\/]/
    const homePath = posix ? /^~(?:\/|$)/ : /^~(?:[\\/]|$)/
    const inputPath = posix ? resolvePosixPathInput(query, homeDir) : resolveUserPathInput(query, homeDir)
    const invalidMachinePath = (!homeDir && homePath.test(inputPath))
        || (posix && /^(?:[a-z]:(?:[\\/]|$)|\\\\)/i.test(inputPath))
    const isAbsolute = posix ? inputPath.startsWith('/') : isAbsoluteMachinePath(inputPath)
    const sanitizedQuery = currentDir && currentDir !== DRIVES_VIEW && separator.test(inputPath) && !isAbsolute
        ? entryPath(currentDir, inputPath, platform)
        : inputPath
    if (!sanitizedQuery || !machineId || invalidMachinePath) return []

    const absoluteQuery = posix ? sanitizedQuery.startsWith('/') : isAbsoluteMachinePath(sanitizedQuery)
    const completion = posix ? splitPosixPathForCompletion(sanitizedQuery) : splitPathForCompletion(sanitizedQuery)
    const currentListing = dirError != null || listingIsPlaceholder ? null : entries
    const canReuseListing = completion && currentDir && currentListing
        && directoryCacheKey(currentDir, platform) === directoryCacheKey(completion.parentDir, platform)
    const completionListing = canReuseListing ? currentListing
        : completionState.status === 'loaded' && completionState.parentDir === completion?.parentDir
            ? completionState.entries
            : null
    const typedKey = directoryCacheKey(sanitizedQuery, platform)
    const entryMatchesPath = (parent: string, entry: MachineDirectoryEntry) =>
        directoryCacheKey(entryPath(parent, entry.name, platform), platform) === typedKey
    const exactEntry = absoluteQuery && (
        (completion && completionListing?.find((entry) => entryMatchesPath(completion.parentDir, entry)))
        || (currentDir && currentListing?.find((entry) => entryMatchesPath(currentDir, entry)))
    )
    const typedPathIsFile = Boolean(exactEntry && exactEntry.type !== 'directory')

    const rows: SuggestionRow[] = []
    if (absoluteQuery && isWithinWorkspaceRoots(sanitizedQuery, workspaceRoots, platform) && !typedPathIsFile) {
        const listed = (exactEntry && exactEntry.type === 'directory')
            || (completion?.prefix === '' && completionListing !== null)
            || (currentDir && currentListing && typedKey === directoryCacheKey(currentDir, platform))
        const missingParent = completionState.status === 'error'
            && completionState.parentDir === completion?.parentDir
            && /ENOENT|no such file/i.test(completionState.error)
        const missing = missingTypedPath === sanitizedQuery || missingParent
            || (completionListing && (showHidden || !completion?.prefix.startsWith('.')))
        rows.push({
            key: 'typed-path',
            kind: listed ? 'use' : missing ? 'create' : 'verify',
            path: sanitizedQuery,
            ...suggestionLabels(sanitizedQuery, posix),
            ...(exactEntry && typeof exactEntry.isGitRepo === 'boolean' ? { isGitRepo: exactEntry.isGitRepo } : {}),
        })
    }

    const base = completion ? completion.parentDir : currentDir
    const listing = (completion ? completionListing : currentListing) ?? []
    const gitFlags = new Map<string, boolean>()
    const nonDirectoryKeys = new Set<string>()
    const liveListings = [
        { parent: currentDir, entries: currentListing },
        { parent: completion?.parentDir, entries: canReuseListing ? null : completionListing },
    ]
    for (const { parent, entries: liveEntries } of liveListings) {
        if (!parent || parent === DRIVES_VIEW || !liveEntries) continue
        for (const entry of liveEntries) {
            if (entry.type !== 'directory') {
                nonDirectoryKeys.add(directoryCacheKey(entryPath(parent, entry.name, platform), platform))
            } else if (typeof entry.isGitRepo === 'boolean') {
                gitFlags.set(directoryCacheKey(entryPath(parent, entry.name, platform), platform), entry.isGitRepo)
            }
        }
    }
    const hiddenSegment = posix ? /(?:^|\/)\.[^./]/ : /(?:^|[\\/])\.[^./\\]/
    const candidates = [...recentPaths, ...knownPaths].filter((path) =>
        !nonDirectoryKeys.has(directoryCacheKey(path, platform))
        && (showHidden || !hiddenSegment.test(path))
        && isWithinWorkspaceRoots(path, workspaceRoots, platform)
    )
    if (base && base !== DRIVES_VIEW) {
        for (const entry of listing) {
            if (entry.type !== 'directory') continue
            const path = entryPath(base, entry.name, platform)
            candidates.push(path)
        }
    }
    const rankedKeys = new Set<string>()
    for (const path of rankPathSuggestions(sanitizedQuery, candidates)) {
        const key = directoryCacheKey(path, platform)
        if (rankedKeys.has(key) || (absoluteQuery && key === typedKey)) continue
        if (!isWithinWorkspaceRoots(path, workspaceRoots, platform)) continue
        rankedKeys.add(key)
        const isGitRepo = gitFlags.get(key)
        rows.push({
            key,
            kind: 'select',
            path,
            ...suggestionLabels(path, posix),
            ...(isGitRepo === undefined ? {} : { isGitRepo }),
        })
        if (rows.length === 12) break
    }
    return rows
}

// mirrors cli/src/runner/worktree.ts (normalizeNameHint + toSlug); keep in sync
export function toWorktreeSlug(name: string): string {
    return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

export function worktreePreview({
    targetPath,
    name,
    platform,
    agent,
}: {
    targetPath: string
    name: string
    platform?: string
    agent: string
}): { kind: 'cursor' } | {
    kind: 'sibling'
    slug: string
    autoNamed: boolean
    path: string
    branch: string
    worktreesParent: string
} {
    if (agent === 'cursor') return { kind: 'cursor' }
    const slug = toWorktreeSlug(name)
    const previewName = slug || 'MMDD-xxxx'
    const windows = usesWindowsPaths(targetPath, platform)
    const normalized = normalizeMachinePath(targetPath, platform)
    const parent = parentOfNormalizedPath(normalized, windows)
    const basename = normalized.slice(normalized.lastIndexOf(windows ? '\\' : '/') + 1)
    const nativePlatform = windows ? 'win32' : 'linux'
    const worktreesParent = entryPath(parent ?? '', `${basename}-worktrees`, nativePlatform)
    return {
        kind: 'sibling',
        slug,
        autoNamed: slug === '',
        path: entryPath(worktreesParent, previewName, nativePlatform),
        branch: `hapi-${previewName}`,
        worktreesParent,
    }
}

export function isWorktreeLocationAllowed(worktreesParent: string, workspaceRoots: readonly string[]): boolean {
    return isWithinWorkspaceRoots(worktreesParent, workspaceRoots)
}
