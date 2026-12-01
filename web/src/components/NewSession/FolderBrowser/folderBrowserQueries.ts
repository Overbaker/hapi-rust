import { queryOptions, useQuery, type QueryClient } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import { apiErrorMessage, type ApiClient } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import type { Machine, MachineDirectoryEntry } from '@/types/api'
import { sanitizeUserPathInput } from '@/utils/path'
import { deriveDriveShortcutsFromPaths, directoryCacheKey, DRIVES_VIEW, entryPath, normalizeMachinePath } from './folderBrowserModel'

export const DIRECTORY_STALE_MS = 15_000
export const DIRECTORY_GC_MS = 300_000

const DRIVES_STALE_MS = 300_000
const LIST_FAILED = 'Failed to list directory'
const EMPTY_ENTRIES: MachineDirectoryEntry[] = []
const EMPTY_DRIVES: Array<{ label: string; path: string }> = []
const inFlightPrefetches = new WeakMap<QueryClient, number>()

function directoryStaleTime(path: string): number {
    return path === DRIVES_VIEW ? DRIVES_STALE_MS : DIRECTORY_STALE_MS
}

export class DirectoryListError extends Error {
    readonly code: 'ENOENT' | 'EACCES' | 'OUTSIDE_ROOTS' | 'NOT_DIRECTORY' | 'OTHER'

    constructor(message: string) {
        super(message)
        this.name = 'DirectoryListError'
        if (/outside .*workspace roots/i.test(message)) {
            this.code = 'OUTSIDE_ROOTS'
        } else if (/not a directory|ENOTDIR/i.test(message)) {
            this.code = 'NOT_DIRECTORY'
        } else if (/EACCES|EPERM|permission denied/i.test(message)) {
            this.code = 'EACCES'
        } else if (/ENOENT|no such file/i.test(message)) {
            this.code = 'ENOENT'
        } else {
            this.code = 'OTHER'
        }
    }
}

export function machineDirectoryQueryOptions(api: ApiClient, machineId: string, path: string, includeHidden: boolean, platform?: string) {
    const requestPath = /^[A-Za-z]:$/.test(path) ? normalizeMachinePath(path, platform) : path
    return queryOptions({
        queryKey: queryKeys.machineDirectory(machineId, directoryCacheKey(path, platform), includeHidden),
        queryFn: async () => {
            // Omitting TanStack's signal keeps the shared read in flight during A→B→A navigation.
            const result = await api.listMachineDirectory(machineId, requestPath, { includeHidden }).catch((error: unknown) => {
                throw new DirectoryListError(apiErrorMessage(error, LIST_FAILED))
            })
            if (result.success !== true || !result.entries) {
                throw new DirectoryListError(result.error ?? LIST_FAILED)
            }
            return result.entries
        },
        staleTime: directoryStaleTime(path),
        gcTime: DIRECTORY_GC_MS,
        retry: false,
        refetchOnWindowFocus: false,
    })
}

export function useDirectoryListing(api: ApiClient, machineId: string | null, path: string | null, includeHidden: boolean, platform?: string) {
    const enabled = Boolean(machineId && path)
    const listing = useQuery({
        ...machineDirectoryQueryOptions(api, machineId ?? '', path ?? '', includeHidden, platform),
        enabled,
        placeholderData: (previous, previousQuery) =>
            enabled && previousQuery?.queryKey[1] === machineId ? previous : undefined,
    })
    const { data, isPlaceholderData: isPlaceholder, isFetching, isLoading, dataUpdatedAt, status, refetch } = listing
    const entries = data ?? EMPTY_ENTRIES
    const error = listing.error instanceof DirectoryListError ? listing.error : null
    const refetchListing = useCallback(async () => {
        return enabled ? refetch({ cancelRefetch: false }) : undefined
    }, [enabled, refetch])
    return useMemo(() => ({
        entries,
        freshEntries: isPlaceholder ? EMPTY_ENTRIES : entries,
        isPlaceholder,
        isFetching,
        isLoading,
        dataUpdatedAt,
        status,
        error,
        refetch: refetchListing,
    }), [entries, isPlaceholder, isFetching, isLoading, dataUpdatedAt, status, error, refetchListing])
}

export async function prefetchDirectory(queryClient: QueryClient, api: ApiClient, machineId: string, path: string, includeHidden: boolean, platform?: string): Promise<void> {
    const count = inFlightPrefetches.get(queryClient) ?? 0
    if (count >= 2) return
    const options = machineDirectoryQueryOptions(api, machineId, path, includeHidden, platform)
    const state = queryClient.getQueryState(options.queryKey)
    if (state?.fetchStatus === 'fetching'
        || (state?.data && !state.isInvalidated && Date.now() - state.dataUpdatedAt < directoryStaleTime(path))) return

    inFlightPrefetches.set(queryClient, count + 1)
    try {
        await queryClient.prefetchQuery(options)
    } finally {
        const remaining = (inFlightPrefetches.get(queryClient) ?? 1) - 1
        if (remaining) inFlightPrefetches.set(queryClient, remaining)
        else inFlightPrefetches.delete(queryClient)
    }
}

export function useWindowsDrives({
    api,
    machine,
    isWindowsMachine,
    knownPaths,
    enabled,
}: {
    api: ApiClient
    machine: Machine | null
    isWindowsMachine: boolean
    knownPaths: readonly string[]
    enabled: boolean
}): { drives: Array<{ label: string; path: string }>; drivesViewSupported: boolean; isLoading: boolean } {
    const homeDir = machine?.metadata?.homeDir
    const shouldListDrives = Boolean(enabled && machine && isWindowsMachine && !machine.metadata?.workspaceRoots?.length)
    const listing = useQuery({
        ...machineDirectoryQueryOptions(api, machine?.id ?? '', DRIVES_VIEW, false, 'win32'),
        enabled: shouldListDrives,
    })

    const driveEntries = shouldListDrives && !listing.isError ? listing.data : undefined
    const runnerDrives = useMemo(() => {
        if (!driveEntries?.length) return EMPTY_DRIVES
        const drives: Array<{ label: string; path: string }> = []
        const seen = new Set<string>()
        for (const entry of driveEntries) {
            const match = /^([A-Za-z]:)/.exec(sanitizeUserPathInput(entry.name))
            if (!match) continue
            const label = match[1]!.toUpperCase()
            if (seen.has(label)) continue
            seen.add(label)
            drives.push({ label, path: `${label}\\` })
        }
        return drives.length ? drives : EMPTY_DRIVES
    }, [driveEntries])
    const knownPathsKey = JSON.stringify(knownPaths)
    const drives = useMemo(() => {
        if (!shouldListDrives) return EMPTY_DRIVES
        if (runnerDrives.length) return runnerDrives
        const paths: string[] = JSON.parse(knownPathsKey)
        return deriveDriveShortcutsFromPaths([homeDir, ...paths])
    }, [shouldListDrives, runnerDrives, homeDir, knownPathsKey])
    const drivesViewSupported = runnerDrives.length > 0
    const isLoading = listing.isLoading
    return useMemo(() => ({ drives, drivesViewSupported, isLoading }), [drives, drivesViewSupported, isLoading])
}

export function useGitRootStatus({
    api,
    machineId,
    platform,
    targetPath,
    parentPath,
    knownFlag,
    includeHidden = false,
    requireGitDirectory = false,
}: {
    api: ApiClient
    machineId: string | null
    platform?: string
    targetPath: string | null
    parentPath: string | null
    knownFlag?: boolean | null
    includeHidden?: boolean
    requireGitDirectory?: boolean
}): boolean | null {
    const parentEnabled = !requireGitDirectory && Boolean(parentPath)
    const known = requireGitDirectory ? undefined : knownFlag
    const needsEvidence = Boolean(machineId && targetPath && typeof known !== 'boolean')
    const parent = useQuery({
        ...machineDirectoryQueryOptions(api, machineId ?? '', parentPath ?? '', includeHidden, platform),
        enabled: needsEvidence && parentEnabled,
    })
    const parentPending = needsEvidence && parentEnabled && parent.isPending
    const targetKey = targetPath ? directoryCacheKey(targetPath, platform) : null
    const parentEntries = needsEvidence && parentEnabled && parent.isSuccess ? parent.data : undefined
    const parentFlag = useMemo(() => parentEntries && parentPath && targetKey
        ? parentEntries.find((entry) => directoryCacheKey(entryPath(parentPath, entry.name, platform), platform) === targetKey)?.isGitRepo
        : undefined, [parentEntries, parentPath, platform, targetKey])
    const listing = useQuery({
        ...machineDirectoryQueryOptions(api, machineId ?? '', targetPath ?? '', true, platform),
        enabled: needsEvidence && !parentPending && typeof parentFlag !== 'boolean',
    })
    const entries = listing.isSuccess ? listing.data : undefined
    const hasGitMarker = useMemo(() => entries?.some((entry) =>
        (entry.type === 'directory' || (!requireGitDirectory && entry.type === 'file'))
        && (platform === 'win32' ? entry.name.toLowerCase() : entry.name) === '.git'
    ) ?? null, [entries, platform, requireGitDirectory])
    if (typeof known === 'boolean') return known
    if (!needsEvidence || parentPending) return null
    return typeof parentFlag === 'boolean' ? parentFlag : hasGitMarker
}
