import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'
import type { ApiClient } from '@/api/client'
import type { MachineDirectoryEntry, MachineListDirectoryResponse } from '@/types/api'
import { PathBar, type PathBarProps } from './PathBar'
import { DRIVES_VIEW } from './folderBrowserModel'
import { machineDirectoryQueryOptions } from './folderBrowserQueries'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({
        t: (key: string, params?: Record<string, string | number>) => params ? `${key}:${JSON.stringify(params)}` : key,
    }),
}))

type Listing = (machineId: string, path: string, options?: { includeHidden?: boolean }) => Promise<MachineListDirectoryResponse>

function createApi(listing: Listing, create?: (machineId: string, path: string) => Promise<{ success: true; path: string } | { success: false; error: string }>) {
    return {
        listMachineDirectory: vi.fn(listing),
        createMachineDirectory: vi.fn(create ?? (async (_id: string, path: string) => ({ success: true as const, path }))),
    } as unknown as ApiClient & { listMachineDirectory: ReturnType<typeof vi.fn>; createMachineDirectory: ReturnType<typeof vi.fn> }
}

function Harness(props: Partial<PathBarProps> & { api: ApiClient; startEditing?: boolean }) {
    const [editing, setEditing] = useState(props.startEditing ?? false)
    const [currentDir, setCurrentDir] = useState(props.currentDir ?? '/root')
    return (
        <div>
            <PathBar
                machineId="m1"
                platform="linux"
                homeDir="/root"
                workspaceRoots={[]}
                isWindowsMachine={false}
                drivesViewSupported={false}
                entries={[]}
                listingIsPlaceholder={false}
                listError={null}
                recentPaths={[]}
                knownPaths={[]}
                showHidden={false}
                compact={false}
                coarse={false}
                disabled={false}
                {...props}
                currentDir={currentDir}
                editing={editing}
                onEditingChange={(next) => {
                    props.onEditingChange?.(next)
                    setEditing(next)
                }}
                onNavigate={(path) => {
                    props.onNavigate?.(path)
                    setCurrentDir(path)
                    setEditing(false)
                }}
            />
            <span data-testid="current">{currentDir}</span>
        </div>
    )
}

function renderBar(props: Partial<PathBarProps> & { api: ApiClient; startEditing?: boolean }, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
    return { client, ...render(<QueryClientProvider client={client}><Harness {...props} /></QueryClientProvider>) }
}

const input = () => screen.getByTestId('folder-browser-path-input') as HTMLInputElement
const ok = (entries: MachineDirectoryEntry[] = []): MachineListDirectoryResponse => ({ success: true, entries })
const missing: MachineListDirectoryResponse = { success: false, error: 'ENOENT: no such file or directory' }

describe('PathBar', () => {
    it('renders clickable breadcrumbs with a This PC root on Windows', () => {
        const onNavigate = vi.fn()
        const api = createApi(async () => ok())
        renderBar({
            api, onNavigate, platform: 'win32', isWindowsMachine: true, drivesViewSupported: true,
            homeDir: 'C:\\Users\\dev', currentDir: 'D:\\Projects\\atlas-web',
        })
        const crumbs = screen.getAllByTestId('folder-browser-crumb')
        expect(crumbs.map((crumb) => crumb.textContent)).toEqual(['newSession.shortcuts.thisPc', 'D:', 'Projects', 'atlas-web'])
        expect(crumbs.at(-1)).toHaveAttribute('aria-current', 'page')
        fireEvent.click(crumbs[2]!)
        expect(onNavigate).toHaveBeenLastCalledWith('D:\\Projects')
        fireEvent.click(screen.getAllByTestId('folder-browser-crumb')[0]!)
        expect(onNavigate).toHaveBeenLastCalledWith(DRIVES_VIEW)
    })

    it('disables This PC when the runner cannot list drives', () => {
        renderBar({
            api: createApi(async () => ok()), platform: 'win32', isWindowsMachine: true,
            homeDir: 'C:\\Users\\dev', currentDir: 'C:\\Users\\dev',
        })
        expect(screen.getAllByTestId('folder-browser-crumb')[0]).toBeDisabled()
    })

    it('enters edit mode from blank space with an empty input whose placeholder is the current path, and leaves it on blur', () => {
        const onEditingChange = vi.fn()
        renderBar({ api: createApi(async () => ok()), currentDir: '/root/projects', onEditingChange })
        fireEvent.click(screen.getByRole('button', { name: 'newSession.browser.pathHint' }))
        expect(onEditingChange).toHaveBeenLastCalledWith(true)
        expect(input()).toHaveValue('')
        expect(input()).toHaveAttribute('placeholder', '/root/projects')
        expect(input()).toHaveFocus()
        fireEvent.blur(input())
        expect(screen.queryByTestId('folder-browser-path-input')).toBeNull()
        expect(screen.getAllByTestId('folder-browser-crumb').at(-1)).toHaveTextContent('projects')
    })

    it('strips quotes from a pasted Windows path and opens it on Enter', async () => {
        const onNavigate = vi.fn()
        const api = createApi(async (_id, path) => path === 'D:\\Projects\\field-guide' || path === 'D:\\Projects'
            ? ok([{ name: 'field-guide', type: 'directory' }])
            : ok())
        renderBar({
            api, onNavigate, startEditing: true, platform: 'win32', isWindowsMachine: true,
            homeDir: 'C:\\Users\\dev', currentDir: 'C:\\Users\\dev',
        })
        fireEvent.paste(input(), { clipboardData: { getData: () => '"D:\\Projects\\field-guide"' } })
        expect(input()).toHaveValue('D:\\Projects\\field-guide')
        await screen.findByTestId('use-typed-path-btn')
        fireEvent.keyDown(input(), { key: 'Enter' })
        await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('D:\\Projects\\field-guide'))
    })

    it('completes live subdirectories with Tab and opens the completed path on Enter', async () => {
        const onNavigate = vi.fn()
        const api = createApi(async () => ok())
        renderBar({
            api, onNavigate, startEditing: true, currentDir: '/root',
            entries: [
                { name: 'hapi-rust', type: 'directory', isGitRepo: true },
                { name: 'hapi-web', type: 'directory' },
                { name: 'other', type: 'directory' },
                { name: 'README.md', type: 'file' },
            ],
        })
        fireEvent.change(input(), { target: { value: '/root/ha' } })
        const suggestions = screen.getAllByTestId('folder-suggestion-item')
        expect(suggestions.map((item) => item.textContent)).toEqual(['hapi-rust/rootGit', 'hapi-web/root'])
        fireEvent.keyDown(input(), { key: 'ArrowDown' })
        fireEvent.keyDown(input(), { key: 'Tab' })
        expect(input()).toHaveValue('/root/hapi-rust/')
        fireEvent.keyDown(input(), { key: 'Enter' })
        expect(onNavigate).toHaveBeenCalledWith('/root/hapi-rust')
        expect(api.listMachineDirectory).not.toHaveBeenCalled()
    })

    it('verifies an unknown path read-only, then offers and performs Create', async () => {
        const onNavigate = vi.fn()
        const api = createApi(async (_id, path) => path === '/root/notes/April' ? missing
            : path === '/root/notes' ? { success: false, error: 'runner busy' }
                : ok())
        renderBar({ api, onNavigate, startEditing: true, currentDir: '/root' })
        fireEvent.change(input(), { target: { value: '~/notes/April' } })
        await waitFor(() => expect(api.listMachineDirectory).toHaveBeenCalledWith('m1', '/root/notes', { includeHidden: false }))
        const verify = await screen.findByTestId('use-typed-path-btn')
        expect(verify).toHaveTextContent('newSession.browser.goToPath:{"path":"/root/notes/April"}')
        await waitFor(() => expect(screen.queryByText('newSession.searchingPaths')).toBeNull())
        fireEvent.keyDown(input(), { key: 'Enter' })
        const create = await screen.findByTestId('create-and-use-path-btn')
        expect(create).toHaveTextContent('newSession.browser.createAndOpen:{"name":"April"}')
        expect(api.createMachineDirectory).not.toHaveBeenCalled()
        fireEvent.keyDown(input(), { key: 'Enter' })
        await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('/root/notes/April'))
        expect(api.createMachineDirectory).toHaveBeenCalledWith('m1', '/root/notes/April')
    })

    it('opens an existing typed folder after a read-only check without creating it', async () => {
        const onNavigate = vi.fn()
        const api = createApi(async () => ok())
        renderBar({ api, onNavigate, startEditing: true, currentDir: '/root' })
        fireEvent.change(input(), { target: { value: '~/docs/existing' } })
        fireEvent.keyDown(input(), { key: 'Enter' })
        await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('/root/docs/existing'))
        expect(api.createMachineDirectory).not.toHaveBeenCalled()
    })

    it('keeps the bar in edit mode with the runner error when creation fails', async () => {
        const onNavigate = vi.fn()
        const api = createApi(
            async (_id, path) => path === '/root' ? ok([{ name: 'existing', type: 'directory' }]) : missing,
            async () => ({ success: false, error: 'Machine not found' })
        )
        renderBar({ api, onNavigate, startEditing: true, currentDir: '/root', entries: [{ name: 'existing', type: 'directory' }] })
        fireEvent.change(input(), { target: { value: '/root/new-on-old-runner' } })
        const create = await screen.findByTestId('create-and-use-path-btn')
        await act(async () => {
            fireEvent.click(create)
        })
        expect(await screen.findByText('Machine not found')).toBeInTheDocument()
        expect(onNavigate).not.toHaveBeenCalled()
    })

    it('flags file paths and paths for another OS instead of offering to open them', () => {
        const api = createApi(async () => ok())
        renderBar({ api, startEditing: true, currentDir: '/root', entries: [{ name: 'notes.md', type: 'file' }] })
        fireEvent.change(input(), { target: { value: '/root/notes.md' } })
        expect(screen.getByText('newSession.pathIsFile')).toBeInTheDocument()
        expect(screen.queryByTestId('use-typed-path-btn')).toBeNull()
        expect(screen.queryByTestId('create-and-use-path-btn')).toBeNull()
        fireEvent.change(input(), { target: { value: 'D:/Projects/new' } })
        expect(screen.getByText('newSession.enterFullMachinePath')).toBeInTheDocument()
        expect(api.createMachineDirectory).not.toHaveBeenCalled()
    })

    it('reports a typed path that the runner says is a file', async () => {
        const api = createApi(async (_id, path) => path === '/srv/data.bin'
            ? { success: false, error: 'ENOTDIR: not a directory' }
            : ok())
        const onNavigate = vi.fn()
        renderBar({ api, onNavigate, startEditing: true, currentDir: '/root' })
        fireEvent.change(input(), { target: { value: '/srv/data.bin' } })
        await screen.findByTestId(/use-typed-path-btn|create-and-use-path-btn/)
        fireEvent.keyDown(input(), { key: 'Enter' })
        expect(await screen.findByText('newSession.pathIsFile')).toBeInTheDocument()
        expect(screen.queryByTestId('use-typed-path-btn')).toBeNull()
        expect(screen.queryByTestId('create-and-use-path-btn')).toBeNull()
        fireEvent.keyDown(input(), { key: 'Enter' })
        expect(onNavigate).not.toHaveBeenCalled()
    })

    it('keeps suggestions and typed paths inside the workspace roots', () => {
        const api = createApi(async () => ok())
        renderBar({
            api, startEditing: true, currentDir: '/work/Team', workspaceRoots: ['/work/Team'],
            recentPaths: ['/work/team/hapi-private', '/work/Team/hapi-recent'],
        })
        fireEvent.change(input(), { target: { value: 'hapi' } })
        expect(screen.queryByText('hapi-private')).toBeNull()
        expect(screen.getByText('hapi-recent')).toBeInTheDocument()
        fireEvent.change(input(), { target: { value: '/work/Team/../private/project' } })
        expect(screen.getByText('newSession.directoryOutsideWorkspaceRoots')).toBeInTheDocument()
        expect(screen.queryByTestId('use-typed-path-btn')).toBeNull()
    })

    it('ignores a slower completion lookup for an earlier parent', async () => {
        let finishFirst!: (result: MachineListDirectoryResponse) => void
        const api = createApi(async (_id, path) => {
            if (path === '/first') return new Promise((resolve) => { finishFirst = resolve })
            return ok(path === '/second' ? [{ name: 'notes', type: 'directory' }] : [])
        })
        renderBar({ api, startEditing: true, currentDir: '/root' })
        fireEvent.change(input(), { target: { value: '/first/no' } })
        await waitFor(() => expect(api.listMachineDirectory).toHaveBeenCalledWith('m1', '/first', { includeHidden: false }))
        fireEvent.change(input(), { target: { value: '/second/no' } })
        expect(await screen.findByRole('option', { name: /notes/ })).toBeInTheDocument()
        await act(async () => finishFirst(ok([{ name: 'novel', type: 'directory' }])))
        expect(screen.getByRole('option', { name: /notes/ })).toBeInTheDocument()
        expect(screen.queryByText('novel')).toBeNull()
    })
    it('offers Go to instead of Create while the current listing is still loading', async () => {
        const onNavigate = vi.fn()
        const api = createApi(async (_id, path) => path === '/root'
            ? new Promise<MachineListDirectoryResponse>(() => {})
            : ok())
        renderBar({ api, onNavigate, startEditing: true, currentDir: '/root', listingIsPlaceholder: true })
        fireEvent.change(input(), { target: { value: '/root/existing' } })
        expect(screen.getByTestId('use-typed-path-btn')).toHaveTextContent('newSession.browser.goToPath:{"path":"/root/existing"}')
        await waitFor(() => expect(api.listMachineDirectory).toHaveBeenCalledWith('m1', '/root', { includeHidden: false }))
        expect(screen.queryByTestId('create-and-use-path-btn')).toBeNull()
        fireEvent.keyDown(input(), { key: 'Enter' })
        await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('/root/existing'))
        expect(api.createMachineDirectory).not.toHaveBeenCalled()
    })

    it('drops a pending check once the editor closes', async () => {
        let finish!: (result: MachineListDirectoryResponse) => void
        const onNavigate = vi.fn()
        const api = createApi(async (_id, path) => path === '/srv/slow' ? new Promise((resolve) => { finish = resolve }) : missing)
        renderBar({ api, onNavigate, startEditing: true, currentDir: '/root' })
        fireEvent.change(input(), { target: { value: '/srv/slow' } })
        await screen.findByTestId(/use-typed-path-btn|create-and-use-path-btn/)
        fireEvent.keyDown(input(), { key: 'Enter' })
        await waitFor(() => expect(finish).toBeDefined())
        fireEvent.blur(input())
        expect(screen.queryByTestId('folder-browser-path-input')).toBeNull()
        await act(async () => finish(ok()))
        expect(onNavigate).not.toHaveBeenCalled()
        expect(screen.getByTestId('current')).toHaveTextContent('/root')
    })

    it('refreshes the parent listing after a create even when the editor already closed', async () => {
        let finish!: (result: { success: true; path: string }) => void
        const onNavigate = vi.fn()
        const api = createApi(async () => missing, () => new Promise((resolve) => { finish = resolve }))
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        const parentKey = machineDirectoryQueryOptions(api, 'm1', '/srv', false, 'linux').queryKey
        client.setQueryData(parentKey, [])
        renderBar({ api, onNavigate, startEditing: true, currentDir: '/root' }, client)
        fireEvent.change(input(), { target: { value: '/srv/new' } })
        fireEvent.click(await screen.findByTestId('create-and-use-path-btn'))
        expect(api.createMachineDirectory).toHaveBeenCalledWith('m1', '/srv/new')
        fireEvent.blur(input())
        await act(async () => finish({ success: true, path: '/srv/new' }))
        await waitFor(() => expect(client.getQueryState(parentKey)?.isInvalidated).toBe(true))
        expect(onNavigate).not.toHaveBeenCalled()
    })

    it('shows breadcrumbs outside the workspace roots as plain text', () => {
        const onNavigate = vi.fn()
        renderBar({ api: createApi(async () => ok()), onNavigate, currentDir: '/srv/other', workspaceRoots: ['/work/Team'] })
        expect(screen.queryAllByTestId('folder-browser-crumb')).toHaveLength(0)
        fireEvent.click(screen.getByText('srv'))
        expect(onNavigate).not.toHaveBeenCalled()
        expect(screen.getByText('other')).toHaveAttribute('aria-current', 'page')
    })

    const group = (element: Element) => element.closest('[data-crumb-group]') as HTMLElement

    it('collapses ancestors by container width while the current crumb stays last with an end ellipsis', () => {
        const deep = '/root/very/long/path/with/many/segments/and-a-really-long-current-folder-name-here'
        renderBar({ api: createApi(async () => ok()), currentDir: deep })
        expect(screen.getByTestId('folder-browser-pathbar')).toHaveClass('@container')
        const nav = screen.getByTestId('folder-browser-crumbs')
        expect(nav).toHaveClass('@container', 'min-w-0', 'overflow-hidden')
        const crumbs = screen.getAllByTestId('folder-browser-crumb')
        expect(crumbs.map((crumb) => crumb.textContent)).toEqual(['/', 'many', 'segments', 'and-a-really-long-current-folder-name-here'])
        const current = crumbs.at(-1)!
        expect(current.parentElement).toBe(nav)
        expect(nav.lastElementChild).toBe(current)
        expect(current).toHaveClass('truncate', 'shrink', 'max-w-full', 'min-w-[min(100%,4rem)]')
        expect(current).not.toHaveAttribute('dir')
        expect(current.className).not.toMatch(/@max-|hidden/)
        expect(group(crumbs[0]!)).toHaveClass('@max-[24rem]:hidden')
        expect(group(crumbs[1]!)).toHaveClass('@max-[24rem]:hidden')
        expect(group(crumbs[2]!)).toHaveClass('@max-[14rem]:hidden')
        expect(group(screen.getByTestId('folder-browser-crumb-overflow'))).toHaveClass('flex', 'shrink-0')
        expect(screen.getByTestId('folder-browser-path-hint')).toHaveClass('hidden', '@min-[30rem]:inline')

        fireEvent.click(screen.getByRole('button', { name: 'newSession.browser.pathHint' }))
        const placeholder = input().getAttribute('placeholder')!
        expect(placeholder.startsWith('…')).toBe(true)
        expect(deep.endsWith(placeholder.slice(1))).toBe(true)
        expect(placeholder.length).toBeLessThanOrEqual(64)
    })

    it('folds This PC and older ancestors into the overflow button first when the bar narrows', () => {
        renderBar({
            api: createApi(async () => ok()), platform: 'win32', isWindowsMachine: true, drivesViewSupported: true,
            homeDir: 'C:\\Users\\dev', currentDir: 'D:\\Projects\\acme\\a-very-long-project-folder-name', compact: true,
        })
        const crumbs = screen.getAllByTestId('folder-browser-crumb')
        expect(crumbs.map((crumb) => crumb.textContent)).toEqual(['newSession.shortcuts.thisPc', 'D:', 'Projects', 'acme', 'a-very-long-project-folder-name'])
        for (const crumb of crumbs.slice(0, 3)) expect(group(crumb)).toHaveClass('@max-[24rem]:hidden')
        expect(group(crumbs[3]!)).toHaveClass('@max-[14rem]:hidden', 'min-w-0', 'shrink-[16]')
        const overflow = group(screen.getByTestId('folder-browser-crumb-overflow'))
        expect(overflow).toHaveClass('hidden', '@max-[24rem]:flex', 'shrink-0')
        expect(screen.getByTestId('folder-browser-crumbs').lastElementChild).toBe(crumbs.at(-1))
    })

    it('shows the overflow button only below the narrow threshold when just the parent can fold', () => {
        renderBar({ api: createApi(async () => ok()), currentDir: '/root' })
        const crumbs = screen.getAllByTestId('folder-browser-crumb')
        expect(crumbs.map((crumb) => crumb.textContent)).toEqual(['/', 'root'])
        expect(group(crumbs[0]!)).toHaveClass('@max-[14rem]:hidden')
        expect(group(screen.getByTestId('folder-browser-crumb-overflow'))).toHaveClass('hidden', '@max-[14rem]:flex')
    })

    it('keeps coarse crumbs at 44px inside the taller bar with inset focus rings', () => {
        renderBar({
            api: createApi(async () => ok()), coarse: true, platform: 'win32', isWindowsMachine: true, drivesViewSupported: true,
            homeDir: 'C:\\Users\\dev', currentDir: 'D:\\Projects\\a-very-long-project-folder-name',
        })
        expect(screen.getByTestId('folder-browser-pathbar')).toHaveClass('h-12', 'items-center', 'border')
        const controls = [
            ...screen.getAllByTestId('folder-browser-crumb'),
            screen.getByTestId('folder-browser-crumb-overflow'),
            screen.getByTestId('folder-browser-path-edit'),
        ]
        for (const control of controls) {
            expect(control).toHaveClass('min-w-11', 'min-h-11', 'focus-visible:ring-inset')
            expect(control.className).not.toMatch(/\bh-12\b/)
        }
        for (const crumb of screen.getAllByTestId('folder-browser-crumb')) expect(crumb).toHaveClass('h-11')
        expect(screen.getByText('newSession.shortcuts.thisPc')).toHaveClass('focus-visible:ring-inset')
        fireEvent.click(screen.getByTestId('folder-browser-path-edit'))
        expect(screen.getByTestId('folder-browser-pathbar')).toHaveClass('h-12')
    })

    it('refreshes every cached ancestor of a created nested folder on that machine', async () => {
        const onNavigate = vi.fn()
        const api = createApi(async (_id, path) => path === '/work' ? ok([{ name: 'other', type: 'directory' }]) : missing)
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        const key = (machineId: string, path: string, includeHidden: boolean) =>
            machineDirectoryQueryOptions(api, machineId, path, includeHidden, 'linux').queryKey
        for (const [machineId, path, hidden] of [
            ['m1', '/', false], ['m1', '/work', false], ['m1', '/work', true], ['m1', '/work/client', false],
            ['m1', '/workshop', false], ['m1', '/other', false], ['m2', '/work', false],
        ] as const) client.setQueryData(key(machineId, path, hidden), [])
        renderBar({ api, onNavigate, startEditing: true, currentDir: '/root' }, client)
        fireEvent.change(input(), { target: { value: '/work/client/demo' } })
        fireEvent.click(await screen.findByTestId('create-and-use-path-btn'))
        await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('/work/client/demo'))
        const invalidated = (machineId: string, path: string, hidden: boolean) => client.getQueryState(key(machineId, path, hidden))?.isInvalidated
        expect(invalidated('m1', '/', false)).toBe(true)
        expect(invalidated('m1', '/work', false)).toBe(true)
        expect(invalidated('m1', '/work', true)).toBe(true)
        expect(invalidated('m1', '/work/client', false)).toBe(true)
        expect(invalidated('m1', '/workshop', false)).toBe(false)
        expect(invalidated('m1', '/other', false)).toBe(false)
        expect(invalidated('m2', '/work', false)).toBe(false)
    })
})
