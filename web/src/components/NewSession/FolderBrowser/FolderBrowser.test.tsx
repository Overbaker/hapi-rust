import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import type { ApiClient } from '@/api/client'
import type { Machine, MachineDirectoryEntry, MachineListDirectoryResponse } from '@/types/api'
import { int, mulberry32, pick } from '@/test/seededRandom'
import { FolderBrowser, type FolderBrowserProps, type FolderBrowserTarget } from './FolderBrowser'
import { machineDirectoryQueryOptions } from './folderBrowserQueries'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({
        t: (key: string, params?: Record<string, string | number>) => params ? `${key}:${JSON.stringify(params)}` : key,
    }),
}))

type Listing = MachineDirectoryEntry[] | string | Promise<MachineListDirectoryResponse>
type Fs = Record<string, Record<string, Listing>> | ((machineId: string, path: string) => Listing | undefined)

function machine(id: string, platform: string, homeDir: string, extra: Partial<NonNullable<Machine['metadata']>> = {}): Machine {
    return {
        id,
        namespace: 'default',
        seq: 1,
        createdAt: 0,
        updatedAt: 0,
        active: true,
        activeAt: 0,
        metadata: { host: id, platform, happyCliVersion: '1.0.0', homeDir, happyHomeDir: `${homeDir}/.hapi`, ...extra },
        metadataVersion: 1,
        runnerState: null,
        runnerStateVersion: 0,
    }
}

const linux = machine('linux', 'linux', '/root')
const laptop = machine('laptop', 'linux', '/home/alex', { displayName: 'Laptop' })
const windows = machine('win', 'win32', 'C:\\Users\\dev', { displayName: 'Windows PC' })

function createApi(fs: Fs, create?: (machineId: string, path: string) => Promise<{ success: true; path: string } | { success: false; error: string }>) {
    const lookup = (machineId: string, path: string) => typeof fs === 'function' ? fs(machineId, path) : fs[machineId]?.[path]
    return {
        listMachineDirectory: vi.fn(async (machineId: string, path: string): Promise<MachineListDirectoryResponse> => {
            const listing = lookup(machineId, path)
            if (listing === undefined) return { success: false, error: 'ENOENT: no such file or directory' }
            if (typeof listing === 'string') return { success: false, error: listing }
            if (Array.isArray(listing)) return { success: true, entries: listing }
            return listing
        }),
        createMachineDirectory: vi.fn(create ?? (async (_id: string, path: string) => ({ success: true as const, path }))),
    } as unknown as ApiClient & { listMachineDirectory: ReturnType<typeof vi.fn>; createMachineDirectory: ReturnType<typeof vi.fn> }
}

type HarnessProps = Partial<FolderBrowserProps> & { api: ApiClient; echoTarget?: boolean; externalTarget?: string }

function Harness(props: HarnessProps) {
    const [layout, setLayout] = useState(props.layout ?? 'half')
    const [machineId, setMachineId] = useState(props.machineId === undefined ? linux.id : props.machineId)
    const [targetPath, setTargetPath] = useState(props.targetPath ?? '')
    useEffect(() => {
        if (props.externalTarget !== undefined) setTargetPath(props.externalTarget)
    }, [props.externalTarget])
    return (
        <FolderBrowser
            machines={[linux]}
            autoCandidates={{ recentPaths: [], recentProjectPaths: [] }}
            recentProjects={[]}
            knownPaths={[]}
            disabled={false}
            {...props}
            layout={layout}
            machineId={machineId}
            targetPath={props.echoTarget ? targetPath : props.targetPath ?? ''}
            onLayoutChange={(next) => {
                props.onLayoutChange?.(next)
                setLayout(next)
            }}
            onTargetChange={(target, pending) => {
                if (pending) props.onTargetChange?.(target, pending)
                else props.onTargetChange?.(target)
                setTargetPath(target?.path ?? '')
            }}
            onMachineChange={(id, path) => {
                props.onMachineChange?.(id, path)
                setMachineId(id)
            }}
        />
    )
}

function renderBrowser(props: HarnessProps) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(<QueryClientProvider client={client}><Harness {...props} /></QueryClientProvider>)
    return {
        ...view,
        client,
        rerenderWith: (next: HarnessProps) => view.rerender(<QueryClientProvider client={client}><Harness {...next} /></QueryClientProvider>),
    }
}

const rowFor = (path: string) => screen.getAllByTestId('folder-row').find((row) => row.dataset.path === path)
const findRow = async (path: string) => waitFor(() => {
    const row = rowFor(path)
    expect(row).toBeDefined()
    return row!
})
const footer = () => screen.getByTestId('folder-browser-target')
const list = () => screen.getByTestId('folder-browser-list')
const lastTarget = (spy: ReturnType<typeof vi.fn>) => spy.mock.calls.at(-1)?.[0] as FolderBrowserTarget | null | undefined

const ATLAS = '/root/projects/atlas-web'
const projectFs: Fs = {
    linux: {
        '/root': [{ name: 'projects', type: 'directory' }, { name: 'notes.txt', type: 'file' }],
        '/root/projects': [
            { name: 'atlas-web', type: 'directory', isGitRepo: true },
            { name: 'field-guide', type: 'directory', isGitRepo: false },
        ],
        [ATLAS]: [
            { name: 'src', type: 'directory', isGitRepo: false },
            { name: 'docs', type: 'directory', isGitRepo: false },
            { name: 'package.json', type: 'file' },
        ],
        [`${ATLAS}/src`]: [{ name: 'components', type: 'directory', isGitRepo: false }],
        '/root/projects/field-guide': [{ name: 'guide.md', type: 'file' }],
    },
}

describe('FolderBrowser', () => {
    beforeEach(() => {
        localStorage.clear()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('opens the most recent project inline at half height and reports it with its Git status', async () => {
        const onTargetChange = vi.fn()
        const api = createApi(projectFs)
        renderBrowser({ api, onTargetChange, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        const browser = screen.getByTestId('folder-browser')
        expect(browser).toHaveAttribute('data-layout', 'half')
        expect(browser).toHaveAttribute('data-mobile', 'false')
        expect(browser.style.height).toBe('clamp(360px, 48dvh, 460px)')
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(screen.queryByTestId('folder-browser-sidebar')).toBeNull()

        await findRow(`${ATLAS}/src`)
        expect(footer()).toHaveTextContent(ATLAS)
        await waitFor(() => expect(lastTarget(onTargetChange)).toMatchObject({ machineId: 'linux', path: ATLAS, isGitRepo: true }))
        expect(within(footer().parentElement!).getByText('Git')).toBeInTheDocument()
    })

    it('skips missing candidates but stops on other errors', async () => {
        const api = createApi({ linux: { '/gone': 'ENOENT: no such file', '/root/a': [{ name: 'x', type: 'directory' }] } })
        const first = renderBrowser({ api, autoCandidates: { recentPaths: ['/gone', '/root/a'], recentProjectPaths: [] } })
        await findRow('/root/a/x')
        expect(footer()).toHaveTextContent('/root/a')
        first.unmount()

        const flaky = createApi({ linux: { '/flaky': 'runner offline', '/root/a': [] } })
        renderBrowser({ api: flaky, autoCandidates: { recentPaths: ['/flaky', '/root/a'], recentProjectPaths: [] } })
        expect(await screen.findByRole('alert')).toHaveTextContent('runner offline')
        expect(flaky.listMachineDirectory.mock.calls.some(([, path]) => path === '/root/a')).toBe(false)
        expect(footer()).toHaveTextContent('newSession.browser.noTarget')
    })

    it('keeps a failing deep link in the error state while the path bar stays usable', async () => {
        const onTargetChange = vi.fn()
        const api = createApi(projectFs)
        renderBrowser({ api, onTargetChange, routeDirectory: '/root/missing', autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        expect(await screen.findByRole('alert')).toHaveTextContent('newSession.browser.notFound')
        expect(footer()).toHaveTextContent('newSession.browser.noTarget')
        expect(api.listMachineDirectory.mock.calls.some(([, path]) => path === ATLAS)).toBe(false)
        expect(lastTarget(onTargetChange) ?? null).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'root' }))
        await findRow('/root/projects')
        expect(screen.queryByRole('alert')).toBeNull()
    })

    it('has no target at home until a child folder is selected', async () => {
        const onTargetChange = vi.fn()
        renderBrowser({ api: createApi(projectFs), onTargetChange })
        const projects = await findRow('/root/projects')
        expect(footer()).toHaveTextContent('newSession.browser.noTarget')
        fireEvent.click(rowFor('/root/notes.txt')!)
        expect(footer()).toHaveTextContent('newSession.browser.noTarget')
        fireEvent.click(projects)
        expect(footer()).toHaveTextContent('/root/projects')
        await waitFor(() => expect(lastTarget(onTargetChange)?.path).toBe('/root/projects'))
    })

    it('selects on click, enters on double-click keeping the target, and goes back selecting the previous folder', async () => {
        const onTargetChange = vi.fn()
        const api = createApi(projectFs)
        renderBrowser({ api, onTargetChange, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        fireEvent.click(await findRow(`${ATLAS}/src`))
        expect(footer()).toHaveTextContent(`${ATLAS}/src`)
        fireEvent.doubleClick(rowFor(`${ATLAS}/src`)!)
        await findRow(`${ATLAS}/src/components`)
        expect(footer()).toHaveTextContent(`${ATLAS}/src`)
        await waitFor(() => expect(lastTarget(onTargetChange)).toMatchObject({ machineId: 'linux', path: `${ATLAS}/src`, isGitRepo: false }))

        fireEvent.keyDown(list(), { key: 'Backspace' })
        const src = await findRow(`${ATLAS}/src`)
        expect(src).toHaveAttribute('aria-selected', 'true')
        expect(footer()).toHaveTextContent(`${ATLAS}/src`)

        fireEvent.keyDown(list(), { key: 'Backspace' })
        expect(await findRow(ATLAS)).toHaveAttribute('aria-selected', 'true')
        expect(footer()).toHaveTextContent(ATLAS)
    })

    it('relocates to a newer first candidate only until the user interacts', async () => {
        const api = createApi({ linux: { '/root/a': [{ name: 'one', type: 'directory' }], '/root/b': [{ name: 'two', type: 'directory' }], '/root/c': [] } })
        const view = renderBrowser({ api, autoCandidates: { recentPaths: ['/root/a'], recentProjectPaths: [] } })
        await findRow('/root/a/one')
        view.rerenderWith({ api, autoCandidates: { recentPaths: ['/root/b'], recentProjectPaths: [] } })
        fireEvent.click(await findRow('/root/b/two'))
        view.rerenderWith({ api, autoCandidates: { recentPaths: ['/root/c'], recentProjectPaths: [] } })
        await act(async () => {})
        expect(rowFor('/root/b/two')).toBeDefined()
        expect(api.listMachineDirectory.mock.calls.some(([, path]) => path === '/root/c')).toBe(false)
    })

    it('follows target changes made outside the browser', async () => {
        const api = createApi(projectFs)
        const view = renderBrowser({ api, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        await findRow(`${ATLAS}/src`)
        view.rerenderWith({ api, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] }, targetPath: '/root/projects/field-guide' })
        await findRow('/root/projects/field-guide/guide.md')
        expect(footer()).toHaveTextContent('/root/projects/field-guide')
    })

    it('expands and collapses in place without refetching or losing location, selection, or sidebar', async () => {
        const api = createApi(projectFs)
        renderBrowser({ api, echoTarget: true, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        fireEvent.click(await findRow(`${ATLAS}/docs`))
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        expect(screen.getByTestId('folder-browser-sidebar')).toBeInTheDocument()
        await act(async () => {})
        const calls = api.listMachineDirectory.mock.calls.length

        const toggle = screen.getByTestId('folder-browser-layout-toggle')
        expect(toggle).toHaveTextContent('newSession.browser.expand')
        fireEvent.click(toggle)
        const browser = screen.getByTestId('folder-browser')
        expect(browser).toHaveAttribute('data-layout', 'expanded')
        expect(browser.style.height).toContain('var(--app-viewport-height, 100dvh) - 248px')
        expect(toggle).toHaveTextContent('newSession.browser.collapse')
        expect(screen.getByText('newSession.browser.columnName')).toBeInTheDocument()
        expect(rowFor(`${ATLAS}/docs`)).toHaveAttribute('aria-selected', 'true')
        expect(screen.getByTestId('folder-browser-sidebar')).toBeInTheDocument()

        fireEvent.keyDown(list(), { key: 'Escape' })
        expect(browser).toHaveAttribute('data-layout', 'half')
        expect(rowFor(`${ATLAS}/docs`)).toHaveAttribute('aria-selected', 'true')
        expect(footer()).toHaveTextContent(`${ATLAS}/docs`)
        await act(async () => {})
        expect(api.listMachineDirectory.mock.calls.length).toBe(calls)
    })

    it('handles Escape in order: path edit, new folder, then expanded layout', async () => {
        const outer = vi.fn()
        const client = new QueryClient()
        render(
            <QueryClientProvider client={client}>
                <div onKeyDown={(event) => outer(event.key)}>
                    <Harness api={createApi(projectFs)} layout="expanded" autoCandidates={{ recentPaths: [ATLAS], recentProjectPaths: [] }} />
                </div>
            </QueryClientProvider>
        )
        await findRow(`${ATLAS}/src`)
        fireEvent.keyDown(list(), { key: '/' })
        const input = screen.getByTestId('folder-browser-path-input')
        expect(input).toHaveValue('')
        fireEvent.keyDown(input, { key: 'Escape' })
        expect(screen.queryByTestId('folder-browser-path-input')).toBeNull()
        expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-layout', 'expanded')

        fireEvent.keyDown(list(), { key: 'l', ctrlKey: true })
        expect(screen.getByTestId('folder-browser-path-input')).toBeInTheDocument()
        fireEvent.keyDown(screen.getByTestId('folder-browser-path-input'), { key: 'Escape' })

        fireEvent.click(screen.getByTestId('folder-browser-new-folder'))
        fireEvent.keyDown(screen.getByTestId('new-folder-name-input'), { key: 'Escape' })
        expect(screen.queryByTestId('new-folder-name-input')).toBeNull()
        expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-layout', 'expanded')

        fireEvent.keyDown(list(), { key: 'Escape' })
        expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-layout', 'half')
        expect(outer).not.toHaveBeenCalledWith('Escape')
        fireEvent.keyDown(list(), { key: 'Escape' })
        expect(outer).toHaveBeenCalledWith('Escape')
    })

    it('opens a pasted Windows path from the path bar and makes it the target', async () => {
        const onTargetChange = vi.fn()
        const api = createApi({
            win: {
                'C:\\Users\\dev': [{ name: 'Documents', type: 'directory' }],
                'D:\\Projects': [{ name: 'field-guide', type: 'directory', isGitRepo: true }],
                'D:\\Projects\\field-guide': [{ name: 'README.md', type: 'file' }],
            },
        })
        renderBrowser({ api, onTargetChange, machines: [windows], machineId: windows.id })
        await findRow('C:\\Users\\dev\\Documents')
        fireEvent.click(screen.getByRole('button', { name: 'newSession.browser.pathHint' }))
        const input = screen.getByTestId('folder-browser-path-input')
        fireEvent.paste(input, { clipboardData: { getData: () => '"D:\\Projects\\field-guide"' } })
        expect(input).toHaveValue('D:\\Projects\\field-guide')
        await screen.findByTestId('use-typed-path-btn')
        fireEvent.keyDown(input, { key: 'Enter' })
        await findRow('D:\\Projects\\field-guide\\README.md')
        expect(footer()).toHaveTextContent('D:\\Projects\\field-guide')
        await waitFor(() => expect(lastTarget(onTargetChange)).toMatchObject({ machineId: 'win', path: 'D:\\Projects\\field-guide', isGitRepo: true }))
    })

    it('falls back to drive shortcuts derived from known paths when the runner cannot list drives', async () => {
        const api = createApi({
            win: {
                __drives__: 'Not found',
                'C:\\Users\\dev': [],
                'D:\\': [{ name: 'Projects', type: 'directory' }],
            },
        })
        renderBrowser({ api, machines: [windows], machineId: windows.id, knownPaths: ['D:\\Projects\\my-app'] })
        await waitFor(() => expect(screen.getByText('newSession.browser.empty')).toBeInTheDocument())
        expect(screen.getAllByTestId('folder-browser-crumb')[0]).toBeDisabled()
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        expect(await screen.findByTestId('drive-shortcut-C:')).toBeInTheDocument()
        fireEvent.click(screen.getByTestId('drive-shortcut-D:'))
        await findRow('D:\\Projects')
        expect(footer()).toHaveTextContent('newSession.browser.noTarget')
    })

    it('stays inside the workspace roots', async () => {
        const team = machine('team', 'linux', '/root', { workspaceRoots: ['/work/Team'] })
        const api = createApi({ team: { '/work/Team': [{ name: 'hapi-live', type: 'directory' }] } })
        renderBrowser({ api, machines: [team], machineId: team.id, autoCandidates: { recentPaths: ['/root/elsewhere'], recentProjectPaths: [] } })
        await findRow('/work/Team/hapi-live')
        expect(screen.queryByRole('button', { name: 'work' })).toBeNull()
        fireEvent.keyDown(list(), { key: 'Backspace' })
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        expect(screen.queryByText('newSession.shortcuts.home')).toBeNull()
        await act(async () => {})
        expect(api.listMachineDirectory.mock.calls.every(([, path]) => path === '/work/Team')).toBe(true)
    })

    it('creates a folder inline, refreshes the listing, and selects it without entering', async () => {
        const entries: MachineDirectoryEntry[] = [{ name: 'alpha', type: 'directory', isGitRepo: false }]
        const api = createApi((_id, path) => path === '/root/projects' ? [...entries] : undefined, async (_id, path) => {
            entries.push({ name: 'demo', type: 'directory', isGitRepo: false })
            return { success: true, path }
        })
        renderBrowser({ api, layout: 'expanded', autoCandidates: { recentPaths: ['/root/projects'], recentProjectPaths: [] } })
        await findRow('/root/projects/alpha')
        fireEvent.click(screen.getByTestId('folder-browser-new-folder-row'))
        fireEvent.change(screen.getByTestId('new-folder-name-input'), { target: { value: 'demo' } })
        fireEvent.click(screen.getByTestId('create-folder-submit-btn'))
        expect(await findRow('/root/projects/demo')).toHaveAttribute('aria-selected', 'true')
        expect(api.createMachineDirectory).toHaveBeenCalledWith('linux', '/root/projects/demo')
        expect(footer()).toHaveTextContent('/root/projects/demo')
        expect(screen.queryByTestId('new-folder-name-input')).toBeNull()
        expect(rowFor('/root/projects/alpha')).toBeDefined()
    })

    it('rejects invalid names and shows runner errors at the new-folder input', async () => {
        const api = createApi(projectFs, async () => ({ success: false, error: 'Permission denied' }))
        renderBrowser({ api, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        await findRow(`${ATLAS}/src`)
        fireEvent.click(screen.getByTestId('folder-browser-new-folder'))
        fireEvent.change(screen.getByTestId('new-folder-name-input'), { target: { value: 'a/b' } })
        fireEvent.click(screen.getByTestId('create-folder-submit-btn'))
        expect(await screen.findByText('newSession.createFolderFailed')).toBeInTheDocument()
        expect(api.createMachineDirectory).not.toHaveBeenCalled()
        fireEvent.change(screen.getByTestId('new-folder-name-input'), { target: { value: 'protected' } })
        fireEvent.click(screen.getByTestId('create-folder-submit-btn'))
        expect(await screen.findByText('Permission denied')).toBeInTheDocument()
    })

    it('ignores a folder creation that finishes after the user moved elsewhere', async () => {
        let finish!: (result: { success: true; path: string }) => void
        const api = createApi(projectFs, () => new Promise((resolve) => { finish = resolve }))
        const view = renderBrowser({ api, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        await findRow(`${ATLAS}/src`)
        fireEvent.click(screen.getByTestId('folder-browser-new-folder'))
        fireEvent.change(screen.getByTestId('new-folder-name-input'), { target: { value: 'late' } })
        fireEvent.click(screen.getByTestId('create-folder-submit-btn'))
        fireEvent.keyDown(list(), { key: 'Backspace' })
        await findRow(ATLAS)
        await act(async () => finish({ success: true, path: `${ATLAS}/late` }))
        expect(footer()).toHaveTextContent(ATLAS)
        expect(rowFor(ATLAS)).toHaveAttribute('aria-selected', 'true')
        for (const includeHidden of [false, true]) {
            const key = machineDirectoryQueryOptions(api, 'linux', ATLAS, includeHidden, 'linux').queryKey
            const state = view.client.getQueryState(key)
            if (state) expect(state.isInvalidated).toBe(true)
        }
        expect(view.client.getQueryState(machineDirectoryQueryOptions(api, 'linux', ATLAS, false, 'linux').queryKey)).toBeDefined()
    })

    it.each(['double-click', 'Enter'] as const)('keeps a selected child confirmed on %s until its own read proves it unavailable', async (action) => {
        const child = `${ATLAS}/src`
        const response = Promise.withResolvers<MachineListDirectoryResponse>()
        const onTargetChange = vi.fn()
        const api = createApi((_id, path) => path === child
            ? response.promise
            : (projectFs as Record<string, Record<string, Listing>>).linux![path])
        renderBrowser({ api, onTargetChange, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        const row = await findRow(child)
        fireEvent.click(row)
        expect(lastTarget(onTargetChange)).toMatchObject({ path: child, isGitRepo: false, confirmedAt: expect.any(Number) })
        onTargetChange.mockClear()

        if (action === 'Enter') fireEvent.keyDown(list(), { key: 'Enter' })
        else fireEvent.doubleClick(row)
        expect(footer()).toHaveTextContent(child)
        expect(onTargetChange).not.toHaveBeenCalled()
        expect(footer()).not.toHaveAttribute('aria-busy')

        await act(async () => response.resolve({ success: false, error: 'EACCES: permission denied' }))
        expect(await screen.findByRole('alert')).toHaveTextContent('newSession.browser.noPermission')
        expect(lastTarget(onTargetChange)).toBeNull()
    })

    it('reads the Git parent with the visible hidden-files preference', async () => {
        localStorage.setItem('hapi:workspaceBrowserShowHidden', '1')
        const api = createApi(projectFs)
        const onTargetChange = vi.fn()
        renderBrowser({ api, onTargetChange, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        await waitFor(() => expect(lastTarget(onTargetChange)).toMatchObject({ path: ATLAS, isGitRepo: true }))
        expect(api.listMachineDirectory.mock.calls.filter(([, path]) => path === '/root/projects'))
            .toEqual([['linux', '/root/projects', { includeHidden: true }]])
    })

    it('uses the CSS grid transition for the sidebar and a document transition for layout', () => {
        const startViewTransition = vi.fn((update: () => void) => update())
        Object.defineProperty(document, 'startViewTransition', { configurable: true, value: startViewTransition })
        try {
            renderBrowser({ api: createApi(projectFs) })
            fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
            expect(screen.getByTestId('folder-browser-sidebar').closest('[style*="grid-template-columns"]'))
                .toHaveClass('transition-[grid-template-columns]')
            expect(startViewTransition).not.toHaveBeenCalled()

            fireEvent.click(screen.getByTestId('folder-browser-layout-toggle'))
            expect(startViewTransition).toHaveBeenCalledOnce()
        } finally {
            Reflect.deleteProperty(document, 'startViewTransition')
        }
    })

    it('keeps an opening folder in the footer, dimmed and busy, while reporting no target until it loads', async () => {
        let finish!: (result: MachineListDirectoryResponse) => void
        const onTargetChange = vi.fn()
        const api = createApi((_id, path) => path === `${ATLAS}/src`
            ? new Promise((resolve) => { finish = resolve })
            : (projectFs as Record<string, Record<string, Listing>>).linux![path])
        renderBrowser({ api, onTargetChange, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        fireEvent.doubleClick(await findRow(`${ATLAS}/src`))
        await waitFor(() => expect(finish).toBeDefined())
        expect(footer().textContent).toBe(`${ATLAS}/src`)
        expect(screen.queryByText('newSession.browser.noTarget')).toBeNull()
        await waitFor(() => expect(footer()).toHaveAttribute('aria-busy', 'true'))
        expect(footer().textContent).toBe(`${ATLAS}/src`)
        expect(screen.getByTestId('folder-browser-target-pending')).toBeInTheDocument()
        await waitFor(() => expect(lastTarget(onTargetChange) ?? null).toBeNull())

        await act(async () => finish({ success: true, entries: [{ name: 'components', type: 'directory', isGitRepo: false }] }))
        await findRow(`${ATLAS}/src/components`)
        expect(footer().textContent).toBe(`${ATLAS}/src`)
        expect(footer()).not.toHaveAttribute('aria-busy')
        expect(screen.queryByTestId('folder-browser-target-pending')).toBeNull()
        await waitFor(() => expect(lastTarget(onTargetChange)?.path).toBe(`${ATLAS}/src`))
    })

    it('shows the no-target hint at the protected home folder', async () => {
        let finish!: (result: MachineListDirectoryResponse) => void
        const onTargetChange = vi.fn()
        const api = createApi((_id, path) => path === '/root'
            ? new Promise((resolve) => { finish = resolve })
            : undefined)
        renderBrowser({ api, onTargetChange })
        await waitFor(() => expect(finish).toBeDefined())
        expect(footer().textContent).toBe('')
        await waitFor(() => expect(footer()).toHaveAttribute('aria-busy', 'true'))
        expect(footer().textContent).toBe('')
        expect(screen.getByTestId('folder-browser-target-pending')).toBeInTheDocument()
        expect(screen.queryByText('newSession.browser.noTarget')).toBeNull()
        await act(async () => finish({ success: true, entries: [{ name: 'projects', type: 'directory', isGitRepo: false }] }))
        await findRow('/root/projects')
        expect(footer()).toHaveTextContent('newSession.browser.noTarget')
        expect(footer()).not.toHaveAttribute('aria-busy')
        expect(screen.queryByTestId('folder-browser-target-pending')).toBeNull()
        expect(lastTarget(onTargetChange) ?? null).toBeNull()
    })

    it('keeps the footer box identical while loading, loaded, and without a target', async () => {
        let finish!: (result: MachineListDirectoryResponse) => void
        const api = createApi((_id, path) => path === `${ATLAS}/src`
            ? new Promise((resolve) => { finish = resolve })
            : (projectFs as Record<string, Record<string, Listing>>).linux![path])
        renderBrowser({ api, machines: [linux, laptop], autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        const box = () => screen.getByTestId('folder-browser-footer')
        const line = () => box().firstElementChild as HTMLElement
        const slot = () => screen.getByTestId('folder-browser-target-slot')
        await findRow(`${ATLAS}/src`)
        await waitFor(() => expect(within(slot()).getByText('Git')).toBeInTheDocument())
        const loaded = { box: box().className, line: line().className, slot: slot().className }
        expect(loaded.slot.split(/\s+/)).toEqual(expect.arrayContaining(['w-10', 'shrink-0']))
        expect(slot().nextElementSibling).toBeNull()
        expect(box()).not.toHaveTextContent('linux')
        expect(box()).not.toHaveTextContent('newSession.browser.openHint')
        expect(loaded.box.split(/\s+/).filter((token) => /^(min-|max-)?h-/.test(token))).toEqual(['h-10'])

        fireEvent.doubleClick(rowFor(`${ATLAS}/src`)!)
        await waitFor(() => expect(footer()).toHaveAttribute('aria-busy', 'true'))
        expect({ box: box().className, line: line().className, slot: slot().className }).toEqual(loaded)
        expect(within(slot()).getByTestId('folder-browser-target-pending')).toHaveClass('h-1', 'w-4')
        expect(within(slot()).queryByText('Git')).toBeNull()

        await act(async () => finish({ success: true, entries: [] }))
        await waitFor(() => expect(footer()).not.toHaveAttribute('aria-busy'))
        expect({ box: box().className, line: line().className, slot: slot().className }).toEqual(loaded)
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        fireEvent.click(screen.getByRole('button', { name: /newSession\.shortcuts\.home/ }))
        await findRow('/root/projects')
        expect(footer()).toHaveTextContent('newSession.browser.noTarget')
        expect({ box: box().className, line: line().className, slot: slot().className }).toEqual(loaded)
        expect(slot()).toBeEmptyDOMElement()
    })

    it('keeps a paused (offline) listing pending and reports no target', async () => {
        const onTargetChange = vi.fn()
        renderBrowser({ api: createApi(projectFs), onTargetChange, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        await findRow(`${ATLAS}/src`)
        await waitFor(() => expect(lastTarget(onTargetChange)?.path).toBe(ATLAS))
        try {
            act(() => onlineManager.setOnline(false))
            fireEvent.doubleClick(rowFor(`${ATLAS}/src`)!)
            await waitFor(() => expect(footer()).toHaveAttribute('aria-busy', 'true'))
            expect(footer().textContent).toBe(`${ATLAS}/src`)
            await act(async () => {})
            expect(lastTarget(onTargetChange) ?? null).toBeNull()
            expect(screen.queryByText('newSession.browser.empty')).toBeNull()
        } finally {
            act(() => onlineManager.setOnline(true))
        }
        await findRow(`${ATLAS}/src/components`)
        await waitFor(() => expect(lastTarget(onTargetChange)?.path).toBe(`${ATLAS}/src`))
    })

    it('selects a created folder by the browsed path, not the runner canonical path', async () => {
        const entries: MachineDirectoryEntry[] = [{ name: 'alpha', type: 'directory', isGitRepo: false }]
        const api = createApi((_id, path) => path === '/work/link' ? [...entries] : undefined, async () => {
            entries.push({ name: 'demo', type: 'directory', isGitRepo: false })
            return { success: true, path: '/work/project/demo' }
        })
        renderBrowser({ api, autoCandidates: { recentPaths: ['/work/link'], recentProjectPaths: [] } })
        await findRow('/work/link/alpha')
        fireEvent.click(screen.getByTestId('folder-browser-new-folder'))
        fireEvent.change(screen.getByTestId('new-folder-name-input'), { target: { value: 'demo' } })
        fireEvent.click(screen.getByTestId('create-folder-submit-btn'))
        expect(await findRow('/work/link/demo')).toHaveAttribute('aria-selected', 'true')
        expect(api.createMachineDirectory).toHaveBeenCalledWith('linux', '/work/link/demo')
        await waitFor(() => expect(footer().textContent).toBe('/work/link/demo'))
    })

    it('does not let a read that started before a create overwrite the refreshed listing', async () => {
        let calls = 0
        let finishStale!: (result: MachineListDirectoryResponse) => void
        const api = createApi((_id, path) => {
            if (path !== '/work/link') return undefined
            calls++
            if (calls === 1) return [{ name: 'alpha', type: 'directory', isGitRepo: false }]
            if (calls === 2) return new Promise((resolve) => { finishStale = resolve })
            return [{ name: 'alpha', type: 'directory', isGitRepo: false }, { name: 'demo', type: 'directory', isGitRepo: false }]
        })
        renderBrowser({ api, autoCandidates: { recentPaths: ['/work/link'], recentProjectPaths: [] } })
        await findRow('/work/link/alpha')
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        fireEvent.click(screen.getByRole('button', { name: 'browse.refresh' }))
        await waitFor(() => expect(finishStale).toBeDefined())
        fireEvent.click(screen.getByTestId('folder-browser-new-folder'))
        fireEvent.change(screen.getByTestId('new-folder-name-input'), { target: { value: 'demo' } })
        fireEvent.click(screen.getByTestId('create-folder-submit-btn'))
        expect(await findRow('/work/link/demo')).toHaveAttribute('aria-selected', 'true')
        await act(async () => finishStale({ success: true, entries: [{ name: 'alpha', type: 'directory', isGitRepo: false }] }))
        expect(rowFor('/work/link/demo')).toHaveAttribute('aria-selected', 'true')
        expect(footer().textContent).toBe('/work/link/demo')
    })

    it('treats a later return to the deep-linked path as a normal target change', async () => {
        const api = createApi({
            linux: {
                '/work': [{ name: 'app', type: 'directory', isGitRepo: false }, { name: 'docs', type: 'directory', isGitRepo: false }],
                '/work/app': [{ name: 'src', type: 'directory', isGitRepo: false }],
                '/work/docs': [{ name: 'guide.md', type: 'file' }],
            },
        })
        const props: HarnessProps = { api, echoTarget: true, routeDirectory: '/work/app', targetPath: '/work/app' }
        const view = renderBrowser(props)
        await findRow('/work/app/src')
        fireEvent.keyDown(list(), { key: 'Backspace' })
        fireEvent.doubleClick(await findRow('/work/docs'))
        await findRow('/work/docs/guide.md')
        await waitFor(() => expect(footer().textContent).toBe('/work/docs'))
        view.rerenderWith({ ...props, externalTarget: '/work/app' })
        await findRow('/work/app/src')
        await waitFor(() => expect(footer().textContent).toBe('/work/app'))
    })

    it('turns Show hidden on when a hidden folder is created so it can be selected', async () => {
        const entries: MachineDirectoryEntry[] = [{ name: 'alpha', type: 'directory', isGitRepo: false }]
        const api = createApi(() => undefined, async () => {
            entries.push({ name: '.config', type: 'directory', isGitRepo: false })
            return { success: true, path: '/work/link/.config' }
        })
        api.listMachineDirectory.mockImplementation(async (_id: string, path: string, options?: { includeHidden?: boolean }) => path === '/work/link'
            ? { success: true, entries: entries.filter((entry) => options?.includeHidden || !entry.name.startsWith('.')) }
            : { success: false, error: 'ENOENT: no such file or directory' })
        const view = renderBrowser({ api, autoCandidates: { recentPaths: ['/work/link'], recentProjectPaths: [] } })
        const workKey = machineDirectoryQueryOptions(api, 'linux', '/work', false, 'linux').queryKey
        view.client.setQueryData(workKey, [{ name: 'link', type: 'directory' }])
        await findRow('/work/link/alpha')
        expect(localStorage.getItem('hapi:workspaceBrowserShowHidden')).toBeNull()
        fireEvent.click(screen.getByTestId('folder-browser-new-folder'))
        fireEvent.change(screen.getByTestId('new-folder-name-input'), { target: { value: '.config' } })
        fireEvent.click(screen.getByTestId('create-folder-submit-btn'))
        expect(await findRow('/work/link/.config')).toHaveAttribute('aria-selected', 'true')
        expect(localStorage.getItem('hapi:workspaceBrowserShowHidden')).toBe('1')
        await waitFor(() => expect(footer().textContent).toBe('/work/link/.config'))
        expect(view.client.getQueryState(workKey)?.isInvalidated).toBe(true)
    })

    it('shows the skeleton and never offers Create while an uncached listing is paused offline', async () => {
        const api = createApi((machineId, path) => machineId === 'laptop' && path === '/home/alex/notes'
            ? [{ name: 'todo.md', type: 'file' }]
            : (projectFs as Record<string, Record<string, Listing>>).linux![path])
        renderBrowser({
            api, machines: [linux, laptop], autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] },
            recentProjects: [{ machineId: 'laptop', path: '/home/alex/notes', machineTitle: 'Laptop', lastActiveAt: null }],
        })
        await findRow(`${ATLAS}/src`)
        try {
            act(() => onlineManager.setOnline(false))
            fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
            fireEvent.click(screen.getByRole('button', { name: /notes/ }))
            await waitFor(() => expect(screen.getByTestId('folder-browser-skeleton')).toBeInTheDocument())
            expect(screen.queryByText('newSession.browser.empty')).toBeNull()
            expect(screen.queryAllByTestId('folder-row')).toHaveLength(0)
            fireEvent.keyDown(list(), { key: '/' })
            fireEvent.change(screen.getByTestId('folder-browser-path-input'), { target: { value: '/home/alex/notes/new' } })
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 200))
            })
            expect(screen.getByTestId('use-typed-path-btn')).toBeInTheDocument()
            expect(screen.queryByTestId('create-and-use-path-btn')).toBeNull()
            expect(api.createMachineDirectory).not.toHaveBeenCalled()
        } finally {
            act(() => onlineManager.setOnline(true))
        }
    })

    it('keeps the settled pin and Git visuals through a load shorter than 120ms', async () => {
        const api = createApi((_id, path) => path === `${ATLAS}/src`
            ? new Promise((resolve) => setTimeout(() => resolve({ success: true, entries: [{ name: 'components', type: 'directory', isGitRepo: false }] }), 60))
            : (projectFs as Record<string, Record<string, Listing>>).linux![path])
        renderBrowser({ api, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        await findRow(`${ATLAS}/src`)
        const slot = () => screen.getByTestId('folder-browser-target-slot')
        const pin = () => screen.getByTestId('folder-browser-target-pin')
        await waitFor(() => expect(within(slot()).getByText('Git')).toBeInTheDocument())
        expect(pin().getAttribute('class')).toContain('text-[var(--app-link)]')

        const box = screen.getByTestId('folder-browser-footer')
        const glitches: string[] = []
        const observer = new MutationObserver(() => {
            if (box.querySelector('[aria-busy]')) glitches.push('busy')
            if (box.querySelector('[data-testid="folder-browser-target-pending"]')) glitches.push('pill')
            if (pin().getAttribute('class')?.includes('text-[var(--app-hint)]')) glitches.push('pin')
            if (!within(slot()).queryByText('Git') && !rowFor(`${ATLAS}/src/components`)) glitches.push('git')
        })
        observer.observe(box, { attributes: true, childList: true, subtree: true, characterData: true })
        fireEvent.doubleClick(rowFor(`${ATLAS}/src`)!)
        expect(within(slot()).getByText('Git')).toBeInTheDocument()
        expect(pin().getAttribute('class')).toContain('text-[var(--app-link)]')
        await findRow(`${ATLAS}/src/components`)
        await waitFor(() => expect(footer().textContent).toBe(`${ATLAS}/src`))
        await waitFor(() => expect(within(slot()).queryByText('Git')).toBeNull())
        observer.disconnect()
        expect(glitches).toEqual([])
        expect(pin().getAttribute('class')).toContain('text-[var(--app-link)]')
    })

    it('keeps the initial lookup error without refetching until Retry', async () => {
        const api = createApi(projectFs)
        renderBrowser({ api, routeDirectory: '/root/missing' })
        expect(await screen.findByRole('alert')).toHaveTextContent('newSession.browser.notFound')
        await act(async () => {})
        const calls = () => api.listMachineDirectory.mock.calls.filter(([, path]) => path === '/root/missing').length
        expect(calls()).toBe(1)
        expect(footer()).toHaveTextContent('newSession.browser.noTarget')
        fireEvent.click(screen.getByRole('button', { name: 'button.retry' }))
        await waitFor(() => expect(calls()).toBe(2))
        expect(await screen.findByRole('alert')).toHaveTextContent('newSession.browser.notFound')
        expect(footer()).toHaveTextContent('newSession.browser.noTarget')
    })

    it('reselects the previous folder on Backspace only when the parent lists it', async () => {
        const api = createApi({
            linux: {
                '/root/projects': [{ name: 'atlas-web', type: 'directory', isGitRepo: false }],
                '/root/projects/.cache': [{ name: 'blob', type: 'file' }],
            },
        })
        renderBrowser({ api, autoCandidates: { recentPaths: ['/root/projects/.cache'], recentProjectPaths: [] } })
        await findRow('/root/projects/.cache/blob')
        fireEvent.keyDown(list(), { key: 'Backspace' })
        const atlas = await findRow('/root/projects/atlas-web')
        expect(atlas).toHaveAttribute('aria-selected', 'false')
        await waitFor(() => expect(footer()).toHaveTextContent('/root/projects'))
        expect(footer().textContent).toBe('/root/projects')
    })

    it('applies the route directory only to the machine the browser opened with', async () => {
        const api = createApi({ laptop: { '/home/alex': [{ name: 'notes', type: 'directory' }] } })
        renderBrowser({ api, machines: [linux, laptop], routeDirectory: '/root/missing' })
        expect(await screen.findByRole('alert')).toHaveTextContent('newSession.browser.notFound')
        fireEvent.change(screen.getByTestId('folder-browser-machine'), { target: { value: 'laptop' } })
        await findRow('/home/alex/notes')
        expect(api.listMachineDirectory.mock.calls.some(([machineId, path]) => machineId === 'laptop' && path === '/root/missing')).toBe(false)
    })

    it('drops an offline machine\'s route directory when another machine is picked from the fallback', async () => {
        const api = createApi({ laptop: { '/home/alex': [{ name: 'notes', type: 'directory' }] } })
        renderBrowser({ api, machines: [linux, laptop], machineId: 'offline', routeDirectory: '/home/alex/shared' })
        fireEvent.change(screen.getByTestId('folder-browser-machine-fallback'), { target: { value: 'laptop' } })
        await findRow('/home/alex/notes')
        expect(api.listMachineDirectory.mock.calls.some(([machineId, path]) => machineId === 'laptop' && path === '/home/alex/shared')).toBe(false)
    })

    it('treats a returning external target as a change after git status updates and a move Home', async () => {
        let finishParent!: (result: MachineListDirectoryResponse) => void
        const onTargetChange = vi.fn()
        const api = createApi((_id, path) => {
            if (path === '/root') return [{ name: 'work', type: 'directory', isGitRepo: false }]
            if (path === '/root/work') return new Promise((resolve) => { finishParent = resolve })
            if (path === '/root/work/app') return [{ name: 'src', type: 'directory', isGitRepo: false }]
            return undefined
        })
        const props: HarnessProps = { api, onTargetChange, echoTarget: true, autoCandidates: { recentPaths: ['/root/work/app'], recentProjectPaths: [] } }
        const view = renderBrowser(props)
        await findRow('/root/work/app/src')
        await waitFor(() => expect(lastTarget(onTargetChange)).toMatchObject({ machineId: 'linux', path: '/root/work/app', isGitRepo: null }))
        await act(async () => finishParent({ success: true, entries: [{ name: 'app', type: 'directory', isGitRepo: true }] }))
        await waitFor(() => expect(lastTarget(onTargetChange)).toMatchObject({ machineId: 'linux', path: '/root/work/app', isGitRepo: true }))

        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        fireEvent.click(screen.getByRole('button', { name: /newSession\.shortcuts\.home/ }))
        await findRow('/root/work')
        expect(footer()).toHaveTextContent('newSession.browser.noTarget')

        view.rerenderWith({ ...props, externalTarget: '/root/work/app' })
        await findRow('/root/work/app/src')
        expect(footer()).toHaveTextContent('/root/work/app')
    })

    it('ignores intermediate echoes that arrive late but follows a real change afterwards', async () => {
        const api = createApi(projectFs)
        const props: HarnessProps = { api, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } }
        const view = renderBrowser(props)
        fireEvent.click(await findRow(`${ATLAS}/src`))
        fireEvent.click(rowFor(`${ATLAS}/docs`)!)
        await act(async () => {})
        view.rerenderWith({ ...props, targetPath: `${ATLAS}/src` })
        await act(async () => {})
        expect(rowFor(`${ATLAS}/docs`)).toHaveAttribute('aria-selected', 'true')
        expect(footer()).toHaveTextContent(`${ATLAS}/docs`)
        view.rerenderWith({ ...props, targetPath: `${ATLAS}/docs` })
        await act(async () => {})
        expect(rowFor(`${ATLAS}/docs`)).toHaveAttribute('aria-selected', 'true')
        view.rerenderWith({ ...props, targetPath: `${ATLAS}/src` })
        await findRow(`${ATLAS}/src/components`)
        expect(footer()).toHaveTextContent(`${ATLAS}/src`)
    })

    it('forgets a pending folder creation once the form is dismissed by opening the path editor', async () => {
        let finish!: (result: { success: true; path: string }) => void
        const api = createApi(projectFs, () => new Promise((resolve) => { finish = resolve }))
        const view = renderBrowser({ api, autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        await findRow(`${ATLAS}/src`)
        fireEvent.click(screen.getByTestId('folder-browser-new-folder'))
        fireEvent.change(screen.getByTestId('new-folder-name-input'), { target: { value: 'late' } })
        fireEvent.click(screen.getByTestId('create-folder-submit-btn'))
        fireEvent.keyDown(list(), { key: '/' })
        const input = screen.getByTestId('folder-browser-path-input')
        expect(screen.queryByTestId('new-folder-name-input')).toBeNull()
        await act(async () => finish({ success: true, path: `${ATLAS}/late` }))
        expect(screen.getByTestId('folder-browser-path-input')).toBe(input)
        expect(input).toHaveFocus()
        expect(footer()).toHaveTextContent(ATLAS)
        expect(footer().textContent).toBe(ATLAS)
        const key = machineDirectoryQueryOptions(api, 'linux', ATLAS, false, 'linux').queryKey
        await waitFor(() => expect(view.client.getQueryState(key)?.dataUpdatedAt).toBeGreaterThan(0))
        await waitFor(() => expect(api.listMachineDirectory.mock.calls.filter(([, path]) => path === ATLAS).length).toBeGreaterThan(1))
    })

    it('P12: late listings from the previous machine never change the view or the target', async () => {
        let finishA!: (result: MachineListDirectoryResponse) => void
        const onTargetChange = vi.fn()
        const api = createApi((machineId, path) => {
            if (machineId === 'linux' && path === '/shared/app') return new Promise((resolve) => { finishA = resolve })
            if (machineId === 'laptop' && path === '/shared/app') return [{ name: 'from-b', type: 'directory', isGitRepo: false }]
            return undefined
        })
        renderBrowser({
            api, onTargetChange, machines: [linux, laptop],
            autoCandidates: { recentPaths: ['/shared/app'], recentProjectPaths: [] },
        })
        await waitFor(() => expect(finishA).toBeDefined())
        fireEvent.change(screen.getByTestId('folder-browser-machine'), { target: { value: 'laptop' } })
        await findRow('/shared/app/from-b')
        await act(async () => finishA({ success: true, entries: [{ name: 'from-a', type: 'directory' }] }))
        expect(screen.queryByText('from-a')).toBeNull()
        expect(rowFor('/shared/app/from-b')).toBeDefined()
        expect(lastTarget(onTargetChange)?.machineId).toBe('laptop')
        expect(onTargetChange.mock.calls.some(([target]) => target?.machineId === 'linux')).toBe(false)
        expect(screen.getByTestId('folder-browser-machine')).toHaveValue('laptop')
    })

    it('shows the no-machine state at half height', () => {
        renderBrowser({ api: createApi({}), machines: [], machineId: null })
        const browser = screen.getByTestId('folder-browser')
        expect(browser).toHaveTextContent('misc.noMachines')
        expect(browser.style.height).toBe('clamp(360px, 48dvh, 460px)')
    })

    it('offers the online machines when the selected one is offline', () => {
        const onMachineChange = vi.fn()
        renderBrowser({ api: createApi({}), machines: [linux, laptop], machineId: 'offline', onMachineChange })
        const picker = screen.getByTestId('folder-browser-machine-fallback')
        expect(screen.getByTestId('folder-browser')).not.toHaveTextContent('misc.noMachines')
        fireEvent.change(picker, { target: { value: 'laptop' } })
        expect(onMachineChange.mock.calls[0]?.[0]).toBe('laptop')
    })

    it('P2: the last reported target always equals the footer', async () => {
        const treeFs = (machineId: string, path: string): Listing | undefined => {
            const root = machineId === 'linux' ? '/root' : '/home/alex'
            if (!path.startsWith(root)) return undefined
            const depth = path.slice(root.length).split('/').filter(Boolean).length
            if (depth > 3) return undefined
            return [
                ...['d0', 'd1', 'd2'].map((name) => ({ name, type: 'directory' as const, isGitRepo: name === 'd1' })),
                { name: 'f.txt', type: 'file' as const },
            ]
        }
        for (let seed = 1; seed <= 12; seed++) {
            const random = mulberry32(seed)
            const onTargetChange = vi.fn()
            const view = renderBrowser({
                api: createApi(treeFs), onTargetChange, echoTarget: true, machines: [linux, laptop],
                autoCandidates: { recentPaths: [], recentProjectPaths: [] },
            })
            await waitFor(() => expect(screen.getAllByTestId('folder-row').length).toBeGreaterThan(0))
            for (let step = 0; step < 8; step++) {
                const op = pick(random, ['click', 'click', 'dblclick', 'back', 'paste', 'machine'] as const)
                const rows = screen.queryAllByTestId('folder-row')
                if ((op === 'click' || op === 'dblclick') && rows.length) {
                    const row = pick(random, rows)
                    if (op === 'click') fireEvent.click(row)
                    else fireEvent.doubleClick(row)
                } else if (op === 'back') {
                    fireEvent.keyDown(list(), { key: 'Backspace' })
                } else if (op === 'paste') {
                    const home = (screen.getByTestId('folder-browser-machine') as HTMLSelectElement).value === 'laptop' ? '/home/alex' : '/root'
                    const path = `${home}/d${int(random, 0, 2)}/d${int(random, 0, 2)}`
                    fireEvent.keyDown(list(), { key: '/' })
                    const input = screen.getByTestId('folder-browser-path-input')
                    fireEvent.paste(input, { clipboardData: { getData: () => `"${path}"` } })
                    await screen.findByTestId(/use-typed-path-btn/)
                    fireEvent.keyDown(input, { key: 'Enter' })
                } else if (op === 'machine') {
                    const select = screen.getByTestId('folder-browser-machine') as HTMLSelectElement
                    fireEvent.change(select, { target: { value: select.value === 'linux' ? 'laptop' : 'linux' } })
                }
                await waitFor(() => {
                    expect(list().getAttribute('aria-busy')).toBeNull()
                    const reported = lastTarget(onTargetChange)
                    if (reported) {
                        expect(footer().textContent).toBe(reported.path)
                        expect((screen.getByTestId('folder-browser-machine') as HTMLSelectElement).value).toBe(reported.machineId)
                    } else {
                        expect(footer()).toHaveTextContent('newSession.browser.noTarget')
                    }
                })
                const footerText = footer().textContent ?? ''
                if (!footerText.startsWith('newSession')) {
                    expect(screen.queryAllByTestId('folder-row').find((row) => row.dataset.path === footerText)?.dataset.kind ?? 'directory').toBe('directory')
                }
            }
            view.unmount()
        }
    }, 60_000)
})

describe('FolderBrowser on phones', () => {
    const originalMatchMedia = window.matchMedia
    let mobile = true
    const listeners = new Set<() => void>()
    const setMobile = (next: boolean) => {
        mobile = next
        act(() => listeners.forEach((listener) => listener()))
    }

    beforeEach(() => {
        localStorage.clear()
        mobile = true
        listeners.clear()
        window.matchMedia = ((query: string) => ({
            get matches() {
                return mobile && (query === '(max-width: 639px)' || query === '(pointer: coarse)')
            },
            media: query,
            onchange: null,
            addListener() {},
            removeListener() {},
            addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
            removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
            dispatchEvent: () => false,
        })) as unknown as typeof window.matchMedia
    })

    afterEach(() => {
        window.matchMedia = originalMatchMedia
    })

    it('expands into a full-screen overlay with the target and start bar pinned to the bottom', async () => {
        renderBrowser({
            api: createApi(projectFs),
            machines: [linux, laptop],
            autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] },
            mobileStartBar: <button type="button">newSession.startHere</button>,
        })
        const browser = screen.getByTestId('folder-browser')
        expect(browser).toHaveAttribute('data-mobile', 'true')
        expect(browser.style.height).toBe('clamp(300px, 46dvh, 420px)')
        expect(screen.queryByTestId('folder-browser-machine')).toBeNull()
        expect(screen.queryByRole('button', { name: 'newSession.startHere' })).toBeNull()
        const src = await findRow(`${ATLAS}/src`)
        expect(src.style.height).toBe('44px')

        fireEvent.click(screen.getByTestId('folder-browser-layout-toggle'))
        expect(browser).toHaveAttribute('data-layout', 'expanded')
        expect(browser).toHaveClass('fixed', 'inset-0', 'z-40')
        expect(screen.getByRole('button', { name: 'newSession.startHere' })).toBeInTheDocument()
        expect(footer()).toHaveTextContent(ATLAS)

        fireEvent.click(src)
        expect(footer()).toHaveTextContent(`${ATLAS}/src`)
        fireEvent.click(src)
        await findRow(`${ATLAS}/src/components`)
    })

    it('uses 44px touch targets for every browser control', async () => {
        renderBrowser({ api: createApi(projectFs), autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        await findRow(`${ATLAS}/src`)
        for (const id of ['folder-browser-sidebar-toggle', 'folder-browser-new-folder', 'folder-browser-layout-toggle']) {
            expect(screen.getByTestId(id).className).toMatch(/\bh-11\b/)
        }
        expect(screen.getByTestId('folder-browser-pathbar')).toHaveClass('h-12')
        for (const crumb of screen.getAllByTestId('folder-browser-crumb')) expect(crumb).toHaveClass('h-11')
        expect(screen.queryByTestId('folder-browser-new-folder-row')).toBeNull()
        fireEvent.click(screen.getByTestId('folder-browser-new-folder'))
        expect(screen.getByTestId('new-folder-name-input')).toHaveClass('h-11')
        expect(screen.getByTestId('create-folder-submit-btn')).toHaveClass('h-11')
        expect(screen.getByRole('button', { name: 'button.cancel' })).toHaveClass('h-11')
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        const drawer = await screen.findByRole('dialog')
        for (const button of within(drawer).getAllByRole('button')) expect(button.className).toMatch(/\bh-11\b/)
        expect(within(drawer).getByRole('switch')).toHaveClass('h-11')
    })

    it('lets the drawer Escape follow the browser order and returns focus to the sidebar toggle', async () => {
        renderBrowser({ api: createApi(projectFs), layout: 'expanded', autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        await findRow(`${ATLAS}/src`)
        fireEvent.click(screen.getByTestId('folder-browser-new-folder'))
        const toggle = screen.getByTestId('folder-browser-sidebar-toggle')
        fireEvent.click(toggle)
        const drawer = await screen.findByRole('dialog')
        fireEvent.keyDown(drawer, { key: 'Escape' })
        expect(screen.queryByTestId('new-folder-name-input')).toBeNull()
        expect(screen.getByRole('dialog')).toBeInTheDocument()
        fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-layout', 'expanded')
        await waitFor(() => expect(toggle).toHaveFocus())
    })

    it('makes everything outside the full-screen overlay inert, including the route header, and restores it on collapse', async () => {
        const header = document.createElement('button')
        header.textContent = 'route back'
        const alreadyInert = document.createElement('div')
        alreadyInert.setAttribute('inert', '')
        const page = document.createElement('main')
        const pageSibling = document.createElement('aside')
        const appRoot = document.createElement('div')
        page.append(pageSibling, appRoot)
        document.body.append(header, alreadyInert, page)
        try {
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
            const view = render(
                <QueryClientProvider client={client}>
                    <Harness api={createApi(projectFs)} autoCandidates={{ recentPaths: [ATLAS], recentProjectPaths: [] }} />
                </QueryClientProvider>,
                { container: appRoot },
            )
            await findRow(`${ATLAS}/src`)
            expect(header).not.toHaveAttribute('inert')
            const toggle = screen.getByTestId('folder-browser-layout-toggle')

            fireEvent.click(toggle)
            const browser = screen.getByTestId('folder-browser')
            expect(browser).toHaveClass('fixed', 'inset-0')
            expect(header).toHaveAttribute('inert')
            expect(pageSibling).toHaveAttribute('inert')
            expect(alreadyInert).toHaveAttribute('inert')
            expect(browser).not.toHaveAttribute('inert')
            expect(page).not.toHaveAttribute('inert')
            expect(appRoot).not.toHaveAttribute('inert')
            expect(screen.getByTestId('folder-browser-sidebar-toggle')).toHaveFocus()

            fireEvent.click(screen.getByTestId('folder-browser-layout-toggle'))
            expect(browser).not.toHaveClass('fixed')
            expect(header).not.toHaveAttribute('inert')
            expect(pageSibling).not.toHaveAttribute('inert')
            expect(alreadyInert).toHaveAttribute('inert')
            expect(screen.getByTestId('folder-browser-layout-toggle')).toHaveFocus()

            fireEvent.click(screen.getByTestId('folder-browser-layout-toggle'))
            expect(header).toHaveAttribute('inert')
            view.unmount()
            expect(header).not.toHaveAttribute('inert')
            expect(pageSibling).not.toHaveAttribute('inert')
            expect(alreadyInert).toHaveAttribute('inert')
        } finally {
            header.remove()
            alreadyInert.remove()
            page.remove()
        }
    })

    it('does not touch the rest of the page when expanded on desktop', async () => {
        mobile = false
        const header = document.createElement('button')
        document.body.append(header)
        try {
            renderBrowser({ api: createApi(projectFs), autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
            await findRow(`${ATLAS}/src`)
            fireEvent.click(screen.getByTestId('folder-browser-layout-toggle'))
            expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-layout', 'expanded')
            expect(header).not.toHaveAttribute('inert')
        } finally {
            header.remove()
        }
    })

    it('keeps the desktop sidebar and the phone drawer independent across the breakpoint', async () => {
        mobile = false
        renderBrowser({ api: createApi(projectFs), autoCandidates: { recentPaths: [ATLAS], recentProjectPaths: [] } })
        await findRow(`${ATLAS}/src`)
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        expect(screen.getByTestId('folder-browser-sidebar')).toBeInTheDocument()
        setMobile(true)
        expect(screen.getByTestId('folder-browser')).toHaveAttribute('data-mobile', 'true')
        expect(screen.queryByRole('dialog')).toBeNull()
        expect(screen.queryByTestId('folder-browser-sidebar')).toBeNull()
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        expect(await screen.findByRole('dialog')).toBeInTheDocument()
        setMobile(false)
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(screen.getByTestId('folder-browser-sidebar')).toBeInTheDocument()
        setMobile(true)
        expect(screen.queryByRole('dialog')).toBeNull()
    })
})
