import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError } from '@/api/client'
import { queryKeys } from '@/lib/query-keys'
import { mulberry32, pick } from '@/test/seededRandom'
import type { Machine, MachineDirectoryEntry, MachineListDirectoryResponse } from '@/types/api'
import { DRIVES_VIEW } from './folderBrowserModel'
import {
    DIRECTORY_GC_MS,
    DIRECTORY_STALE_MS,
    DirectoryListError,
    machineDirectoryQueryOptions,
    prefetchDirectory,
    useDirectoryListing,
    useGitRootStatus,
    useWindowsDrives,
} from './folderBrowserQueries'

const clients: QueryClient[] = []

function setup() {
    const queryClient = new QueryClient()
    clients.push(queryClient)
    const api = new ApiClient('')
    const list = vi.spyOn(api, 'listMachineDirectory')
    const wrapper = ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    return { queryClient, api, list, wrapper }
}

function listing(...names: string[]): MachineListDirectoryResponse {
    return { success: true, entries: names.map((name) => ({ name, type: 'directory' })) }
}

afterEach(() => {
    for (const client of clients.splice(0)) client.clear()
})

describe('machineDirectoryQueryOptions', () => {
    it('P8 shares one request across 200 seeded Windows navigation sequences and serves fresh cache hits', async () => {
        const { queryClient, api, list } = setup()
        const response = Promise.withResolvers<MachineListDirectoryResponse>()
        list.mockReturnValue(response.promise)
        const variants = ['D:\\Projects', 'd:/projects/', 'D:/Projects']
        const exactOptions = variants.map((path) => machineDirectoryQueryOptions(api, 'a', path, false))
        const calls = Array.from({ length: 200 }, (_, seed) => {
            const random = mulberry32(seed)
            const variant = Array.from('D:/Projects', (char) =>
                char === '/' ? pick(random, ['/', '\\']) : pick(random, [char.toUpperCase(), char.toLowerCase()])
            ).join('') + pick(random, ['', '/', '\\'])
            return [...exactOptions, machineDirectoryQueryOptions(api, 'a', variant, false)]
        }).flat()
        const pending = calls.map((options) => queryClient.fetchQuery(options))
        expect(list).toHaveBeenCalledTimes(1)
        expect(list).toHaveBeenCalledWith('a', 'D:\\Projects', { includeHidden: false })
        expect(exactOptions[0]).toMatchObject({
            queryKey: queryKeys.machineDirectory('a', 'd:/projects', false),
            staleTime: 15_000,
            gcTime: DIRECTORY_GC_MS,
            retry: false,
            refetchOnWindowFocus: false,
        })

        response.resolve(listing('repo'))
        await Promise.all(pending)
        await expect(queryClient.fetchQuery(exactOptions[1]!)).resolves.toEqual(listing('repo').entries)
        expect(list).toHaveBeenCalledTimes(1)

        await queryClient.fetchQuery(machineDirectoryQueryOptions(api, 'b', variants[0]!, false))
        await queryClient.fetchQuery(machineDirectoryQueryOptions(api, 'a', variants[0]!, true))
        expect(list).toHaveBeenCalledTimes(3)
    })

    it.each([
        ['D:', undefined, 'D:\\'],
        ['d:', 'win32', 'd:\\'],
    ] as const)('requests the Windows drive root for %s', async (path, platform, root) => {
        const { queryClient, api, list } = setup()
        list.mockResolvedValue(listing())
        await queryClient.fetchQuery(machineDirectoryQueryOptions(api, 'a', path, false, platform))
        expect(list).toHaveBeenCalledExactlyOnceWith('a', root, { includeHidden: false })
    })

    it.each([
        ['linux', '/work/Foo\\Bar', '/work/foo/bar', '/work/Foo\\Bar', '/work/foo/bar', 2],
        ['win32', '//SERVER/Share', '\\\\server\\share', '//server/share', '//server/share', 1],
    ] as const)('uses %s cache keys for literal names and UNC spelling', async (platform, first, second, firstKey, secondKey, requests) => {
        const { queryClient, api, list } = setup()
        list.mockResolvedValue(listing())
        const firstOptions = machineDirectoryQueryOptions(api, 'a', first, false, platform)
        const secondOptions = machineDirectoryQueryOptions(api, 'a', second, false, platform)
        expect(firstOptions.queryKey).toEqual(queryKeys.machineDirectory('a', firstKey, false))
        expect(secondOptions.queryKey).toEqual(queryKeys.machineDirectory('a', secondKey, false))
        await Promise.all([queryClient.fetchQuery(firstOptions), queryClient.fetchQuery(secondOptions)])
        expect(list).toHaveBeenCalledTimes(requests)
    })

    it.each([
        ['ENOENT: missing', 'ENOENT'],
        ['No such file', 'ENOENT'],
        ['EACCES: blocked', 'EACCES'],
        ['EPERM: blocked', 'EACCES'],
        ['Permission denied', 'EACCES'],
        ['Path is outside workspace roots', 'OUTSIDE_ROOTS'],
        ["Directory is outside this machine's workspace roots", 'OUTSIDE_ROOTS'],
        ['Path is not a directory', 'NOT_DIRECTORY'],
        ['ENOTDIR: no directory', 'NOT_DIRECTORY'],
        ['Runner offline', 'OTHER'],
    ])('classifies %s as %s and leaves the data cache empty', async (message, code) => {
        const { queryClient, api, list } = setup()
        list.mockResolvedValue({ success: false, entries: [], error: message })
        const options = machineDirectoryQueryOptions(api, 'a', '/work', false)
        const pending = queryClient.fetchQuery(options)
        await expect(pending).rejects.toBeInstanceOf(DirectoryListError)
        await expect(pending).rejects.toMatchObject({ code, message })
        expect(queryClient.getQueryData(options.queryKey)).toBeUndefined()
        expect(list).toHaveBeenCalledTimes(1)
    })

    it('rejects a success response without entries and classifies a hub error', async () => {
        const { queryClient, api, list } = setup()
        list.mockResolvedValueOnce({ success: true })
            .mockRejectedValueOnce(new ApiError('HTTP 403', 403, undefined, '{"error":"Permission denied"}'))
        const options = machineDirectoryQueryOptions(api, 'a', '/work', false)
        await expect(queryClient.fetchQuery(options)).rejects.toMatchObject({ code: 'OTHER' })
        expect(queryClient.getQueryData(options.queryKey)).toBeUndefined()
        await expect(queryClient.fetchQuery(options)).rejects.toMatchObject({ code: 'EACCES', message: 'Permission denied' })
    })
})

describe('useDirectoryListing', () => {
    it('keeps rows only on the same machine and ignores a late navigation response', async () => {
        const { api, list, wrapper } = setup()
        const slow = Promise.withResolvers<MachineListDirectoryResponse>()
        const other = Promise.withResolvers<MachineListDirectoryResponse>()
        list.mockResolvedValueOnce(listing('previous')).mockReturnValueOnce(slow.promise).mockReturnValueOnce(other.promise)
        const { result, rerender } = renderHook(
            ({ machineId, path }) => useDirectoryListing(api, machineId, path, false),
            { initialProps: { machineId: 'a', path: '/work' }, wrapper }
        )
        await waitFor(() => expect(result.current.entries).toEqual(listing('previous').entries))
        expect(result.current.freshEntries).toBe(result.current.entries)

        rerender({ machineId: 'a', path: '/slow' })
        expect(result.current).toMatchObject({
            entries: listing('previous').entries, freshEntries: [], isPlaceholder: true, isFetching: true, isLoading: false,
        })
        const placeholder = result.current
        rerender({ machineId: 'a', path: '/slow' })
        expect(result.current).toBe(placeholder)

        rerender({ machineId: 'b', path: '/slow' })
        expect(result.current).toMatchObject({ entries: [], isPlaceholder: false, isFetching: true, isLoading: true })

        await act(async () => {
            other.resolve(listing('next-machine'))
            slow.resolve(listing('old-machine'))
        })
        await waitFor(() => expect(result.current.entries).toEqual(listing('next-machine').entries))
        expect(result.current.isPlaceholder).toBe(false)
        expect(result.current.freshEntries).toBe(result.current.entries)
    })

    it('reuses a deferred read across an A to B to A observer transition', async () => {
        const { api, list, wrapper } = setup()
        const first = Promise.withResolvers<MachineListDirectoryResponse>()
        const other = Promise.withResolvers<MachineListDirectoryResponse>()
        list.mockImplementation((_, path) => path === '/a' ? first.promise : other.promise)
        const { result, rerender } = renderHook(
            ({ path }) => useDirectoryListing(api, 'machine', path, false, 'linux'),
            { initialProps: { path: '/a' }, wrapper }
        )
        rerender({ path: '/b' })
        rerender({ path: '/a' })
        expect(list.mock.calls.map(([, path]) => path)).toEqual(['/a', '/b'])
        await act(async () => {
            other.resolve(listing('b'))
            first.resolve(listing('a'))
        })
        await waitFor(() => expect(result.current.entries).toEqual(listing('a').entries))
    })

    it.each([[null, '/work'], ['a', null]] as const)('disables listing for machine %s and path %s', async (machineId, path) => {
        const { api, list, wrapper } = setup()
        const { result } = renderHook(() => useDirectoryListing(api, machineId, path, false), { wrapper })
        expect(result.current).toMatchObject({ entries: [], isPlaceholder: false, isLoading: false, isFetching: false, error: null })
        await expect(result.current.refetch()).resolves.toBeUndefined()
        expect(list).not.toHaveBeenCalled()
    })

    it('exposes a typed error and permits an explicit retry', async () => {
        const { api, list, wrapper } = setup()
        list.mockResolvedValueOnce({ success: false, error: 'ENOTDIR' }).mockResolvedValueOnce(listing('repo'))
        const { result } = renderHook(() => useDirectoryListing(api, 'a', '/work', true), { wrapper })
        await waitFor(() => expect(result.current.error?.code).toBe('NOT_DIRECTORY'))
        await act(async () => { await result.current.refetch() })
        await waitFor(() => expect(result.current.entries).toEqual(listing('repo').entries))
        expect(result.current.error).toBeNull()
    })

    it('shares a deferred refresh when cached data is present', async () => {
        const { queryClient, api, list, wrapper } = setup()
        queryClient.setQueryData(queryKeys.machineDirectory('a', '/work', false), listing('cached').entries)
        const refresh = Promise.withResolvers<MachineListDirectoryResponse>()
        list.mockReturnValue(refresh.promise)
        const { result } = renderHook(() => useDirectoryListing(api, 'a', '/work', false, 'linux'), { wrapper })
        expect(list).not.toHaveBeenCalled()
        await act(async () => {
            const first = result.current.refetch()
            const second = result.current.refetch()
            expect(list).toHaveBeenCalledTimes(1)
            refresh.resolve(listing('refreshed'))
            await Promise.all([first, second])
        })
        await waitFor(() => expect(result.current.freshEntries).toEqual(listing('refreshed').entries))
        expect(list).toHaveBeenCalledTimes(1)
    })
})

describe('prefetchDirectory', () => {
    it('skips fresh data and prefetches again after the 15-second freshness window', async () => {
        const { queryClient, api, list } = setup()
        list.mockResolvedValue(listing('repo'))
        await prefetchDirectory(queryClient, api, 'a', '/work', false)
        await prefetchDirectory(queryClient, api, 'a', '/work', false)
        expect(list).toHaveBeenCalledTimes(1)
        queryClient.setQueryData(queryKeys.machineDirectory('a', '/work', false), [], {
            updatedAt: Date.now() - DIRECTORY_STALE_MS,
        })
        await prefetchDirectory(queryClient, api, 'a', '/work', false)
        expect(list).toHaveBeenCalledTimes(2)
    })

    it('caps distinct requests at two and releases slots after success and failure', async () => {
        const { queryClient, api, list } = setup()
        const { queryClient: otherClient } = setup()
        const first = Promise.withResolvers<MachineListDirectoryResponse>()
        const second = Promise.withResolvers<MachineListDirectoryResponse>()
        list.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValue(listing())
        const pending = prefetchDirectory(queryClient, api, 'a', '/first', false)
        await prefetchDirectory(queryClient, api, 'a', '/first', false)
        const other = prefetchDirectory(queryClient, api, 'a', '/second', false)
        await prefetchDirectory(queryClient, api, 'b', '/third', false)
        expect(list.mock.calls.map(([, path]) => path)).toEqual(['/first', '/second'])
        await prefetchDirectory(otherClient, api, 'b', '/outside', false)
        expect(list.mock.calls.map(([, path]) => path)).toEqual(['/first', '/second', '/outside'])
        first.resolve({ success: false, error: 'ENOENT' })
        second.resolve(listing())
        await expect(Promise.all([pending, other])).resolves.toEqual([undefined, undefined])
        await prefetchDirectory(queryClient, api, 'b', '/third', false)
        expect(list.mock.calls.map(([, path]) => path)).toEqual(['/first', '/second', '/outside', '/third'])
    })

    it('prefetches a freshly invalidated directory using the platform cache key', async () => {
        const { queryClient, api, list } = setup()
        const path = '/work/Foo\\Bar'
        const queryKey = queryKeys.machineDirectory('a', path, false)
        list.mockResolvedValue(listing('new'))
        queryClient.setQueryData(queryKey, listing('old').entries)
        await queryClient.invalidateQueries({ queryKey, refetchType: 'none' })
        await prefetchDirectory(queryClient, api, 'a', path, false, 'linux')
        expect(list).toHaveBeenCalledOnce()
        expect(queryClient.getQueryData(queryKey)).toEqual(listing('new').entries)
    })
})

const windowsMachine: Machine = {
    id: 'win',
    namespace: 'default',
    seq: 0,
    createdAt: 0,
    updatedAt: 0,
    active: true,
    activeAt: 0,
    metadata: { host: 'pc', platform: 'win32', happyCliVersion: '1.0.0', homeDir: 'C:\\Users\\dev' },
    metadataVersion: 0,
    runnerState: null,
    runnerStateVersion: 0,
}

describe('useWindowsDrives', () => {
    const knownPaths = ['d:/Projects/example', 'D:\\other', '/unix']
    const fallback = [{ label: 'C:', path: 'C:\\' }, { label: 'D:', path: 'D:\\' }]

    it('shares the drive listing key and deduplicates runner drive entries', async () => {
        const { queryClient, api, list, wrapper } = setup()
        list.mockResolvedValue(listing('"e:"', 'Z:\\', 'e:/', 'invalid'))
        const { result, rerender } = renderHook(() => ({
            drives: useWindowsDrives({ api, machine: windowsMachine, isWindowsMachine: true, knownPaths, enabled: true }),
            listing: useDirectoryListing(api, windowsMachine.id, DRIVES_VIEW, false),
        }), { wrapper })
        expect(result.current.drives.isLoading).toBe(true)
        await waitFor(() => expect(result.current.drives).toEqual({
            drives: [{ label: 'E:', path: 'E:\\' }, { label: 'Z:', path: 'Z:\\' }],
            drivesViewSupported: true,
            isLoading: false,
        }))
        expect(list).toHaveBeenCalledTimes(1)
        expect(result.current.listing.entries).toHaveLength(4)
        const drives = result.current.drives
        rerender()
        expect(result.current.drives).toBe(drives)
        queryClient.setQueryData(queryKeys.machineDirectory('win', DRIVES_VIEW, false), listing('E:').entries, {
            updatedAt: Date.now() - DIRECTORY_STALE_MS * 2,
        })
        await queryClient.fetchQuery(machineDirectoryQueryOptions(api, 'win', DRIVES_VIEW, false, 'win32'))
        expect(list).toHaveBeenCalledTimes(1)
    })

    it.each([{ success: false, error: 'Not found' }, listing(), listing('invalid')])(
        'derives shortcuts when the drive response is unusable (%j)', async (response) => {
            const { api, list, wrapper } = setup()
            list.mockResolvedValue(response)
            const { result, rerender } = renderHook(() => useWindowsDrives({
                api, machine: windowsMachine, isWindowsMachine: true, knownPaths: [...knownPaths], enabled: true,
            }), { wrapper })
            const initialDrives = result.current.drives
            await waitFor(() => expect(result.current.isLoading).toBe(false))
            expect(result.current).toEqual({ drives: fallback, drivesViewSupported: false, isLoading: false })
            expect(result.current.drives).toBe(initialDrives)
            const settled = result.current
            rerender()
            expect(result.current).toBe(settled)
        }
    )

    it.each([
        [windowsMachine, true, false],
        [null, true, true],
        [windowsMachine, false, true],
        [{ ...windowsMachine, metadata: { ...windowsMachine.metadata!, workspaceRoots: ['D:/Projects'] } }, true, true],
    ] satisfies Array<[Machine | null, boolean, boolean]>)('suppresses drive discovery on an ineligible machine', (machine, isWindowsMachine, enabled) => {
        const { api, list, wrapper } = setup()
        const { result } = renderHook(() => useWindowsDrives({ api, machine, isWindowsMachine, knownPaths, enabled }), { wrapper })
        expect(result.current).toEqual({ drives: [], drivesViewSupported: false, isLoading: false })
        expect(list).not.toHaveBeenCalled()
    })
})

describe('useGitRootStatus', () => {
    it.each([true, false])('uses the known Git flag %s without requesting a directory', (knownFlag) => {
        const { api, list, wrapper } = setup()
        const { result } = renderHook(() => useGitRootStatus({ api, machineId: 'a', targetPath: '/repo', parentPath: '/', knownFlag }), { wrapper })
        expect(result.current).toBe(knownFlag)
        expect(list).not.toHaveBeenCalled()
    })

    it.each([true, false])('uses a cached parent Git flag %s without probing the target', (isGitRepo) => {
        const { queryClient, api, list, wrapper } = setup()
        queryClient.setQueryData(queryKeys.machineDirectory('a', 'd:/projects', false), [
            { name: 'Repo', type: 'directory', isGitRepo },
        ])
        const { result } = renderHook(() => useGitRootStatus({
            api, machineId: 'a', platform: 'win32', targetPath: 'd:/projects/repo/', parentPath: 'D:\\Projects',
        }), { wrapper })
        expect(result.current).toBe(isGitRepo)
        expect(list).not.toHaveBeenCalled()
    })

    it('uses the browser parent cache key when hidden entries are included', () => {
        const { queryClient, api, list, wrapper } = setup()
        queryClient.setQueryData(queryKeys.machineDirectory('a', '/work', false), [])
        queryClient.setQueryData(queryKeys.machineDirectory('a', '/work', true), [
            { name: '.repo', type: 'directory', isGitRepo: true },
        ])
        const { result } = renderHook(() => useGitRootStatus({
            api, machineId: 'a', platform: 'linux', targetPath: '/work/.repo', parentPath: '/work', includeHidden: true,
        }), { wrapper })
        expect(result.current).toBe(true)
        expect(list).not.toHaveBeenCalled()
    })

    it.each([
        { success: false, error: 'EACCES' },
        listing('elsewhere'),
        listing('repo'),
    ])('waits for the parent before probing the hidden listing if needed (%j)', async (parentResponse) => {
        const { api, list, wrapper } = setup()
        const parent = Promise.withResolvers<MachineListDirectoryResponse>()
        list.mockReturnValueOnce(parent.promise).mockResolvedValueOnce(listing('.git'))
        const { result } = renderHook(() => useGitRootStatus({
            api, machineId: 'a', platform: 'linux', targetPath: '/work/repo', parentPath: '/work',
        }), { wrapper })
        expect(result.current).toBeNull()
        expect(list.mock.calls).toEqual([['a', '/work', { includeHidden: false }]])
        await act(async () => { parent.resolve(parentResponse) })
        await waitFor(() => expect(result.current).toBe(true))
        expect(list.mock.calls[1]).toEqual(['a', '/work/repo', { includeHidden: true }])
        expect(list).toHaveBeenCalledTimes(2)
    })

    it.each([
        [[{ name: '.git', type: 'file' }], true],
        [[{ name: '.git', type: 'directory' }], true],
        [[{ name: '.git', type: 'other' }], false],
        [[{ name: 'file', type: 'file' }], false],
        [[], false],
    ] satisfies Array<[MachineDirectoryEntry[], boolean]>)('detects Git from hidden entries %j', async (entries, expected) => {
        const { api, list, wrapper } = setup()
        list.mockResolvedValue({ success: true, entries })
        const { result } = renderHook(() => useGitRootStatus({
            api, machineId: 'a', targetPath: '/repo', parentPath: null, knownFlag: null,
        }), { wrapper })
        expect(result.current).toBeNull()
        await waitFor(() => expect(result.current).toBe(expected))
        expect(list).toHaveBeenCalledWith('a', '/repo', { includeHidden: true })
    })

    it.each([
        ['win32', 'D:\\repo', 'directory', true],
        ['win32', 'D:\\repo', 'other', false],
        ['linux', '/repo', 'directory', false],
    ] as const)('uses %s case rules for a .GIT marker of type %s', async (platform, targetPath, type, expected) => {
        const { api, list, wrapper } = setup()
        list.mockResolvedValue({ success: true, entries: [{ name: '.GIT', type }] })
        const { result } = renderHook(() => useGitRootStatus({
            api, machineId: 'a', platform, targetPath, parentPath: null,
        }), { wrapper })
        await waitFor(() => expect(result.current).toBe(expected))
    })

    it.each(['file', 'directory'] as const)('reuses the hidden .git %s listing for Cursor', async (type) => {
        const { api, list, wrapper } = setup()
        list.mockResolvedValue({ success: true, entries: [{ name: '.git', type }] })
        const args = { api, machineId: 'a', targetPath: '/repo', parentPath: null }
        const { result, rerender } = renderHook(({ cursor }: { cursor: boolean }) => ({
            isGitRepo: useGitRootStatus(args),
            gitDirectory: useGitRootStatus({ ...args, targetPath: cursor ? args.targetPath : null, requireGitDirectory: true }),
        }), { initialProps: { cursor: false }, wrapper })
        await waitFor(() => expect(result.current.isGitRepo).toBe(true))
        expect(result.current.gitDirectory).toBeNull()
        rerender({ cursor: true })
        expect(result.current.gitDirectory).toBe(type === 'directory')
        expect(list).toHaveBeenCalledExactlyOnceWith('a', '/repo', { includeHidden: true })
    })

    it('returns null on failure or when the target is cleared', async () => {
        const { queryClient, api, list, wrapper } = setup()
        list.mockResolvedValue({ success: false, error: 'EACCES' })
        const { result, rerender } = renderHook(
            ({ targetPath }: { targetPath: string | null }) => useGitRootStatus({ api, machineId: 'a', targetPath, parentPath: null }),
            { initialProps: { targetPath: '/repo' as string | null }, wrapper }
        )
        await waitFor(() => expect(queryClient.getQueryState(queryKeys.machineDirectory('a', '/repo', true))?.status).toBe('error'))
        expect(result.current).toBeNull()
        rerender({ targetPath: null })
        expect(result.current).toBeNull()
        expect(list).toHaveBeenCalledTimes(1)
    })
})
