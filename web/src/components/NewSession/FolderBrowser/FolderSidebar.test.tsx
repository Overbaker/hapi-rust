import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import type { Machine, MachineListDirectoryResponse } from '@/types/api'
import { FolderSidebar, type FolderSidebarProps } from './FolderSidebar'
import { FolderBrowser } from './FolderBrowser'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({
        t: (key: string, params?: Record<string, string | number>) => params ? `${key}:${JSON.stringify(params)}` : key,
    }),
}))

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

const studio = machine('studio', 'linux', '/home/alex', { displayName: 'Studio PC' })
const laptop = machine('laptop', 'darwin', '/Users/alex', { displayName: 'Laptop' })

function baseProps(overrides: Partial<FolderSidebarProps> = {}): FolderSidebarProps {
    return {
        machines: [studio, laptop],
        machineId: studio.id,
        homeDir: '/home/alex',
        workspaceRoots: [],
        drives: [],
        recentProjects: [
            { machineId: 'studio', path: '/home/alex/atlas-web', machineTitle: 'Studio PC', lastActiveAt: Date.now() - 3_600_000 },
            { machineId: 'laptop', path: '/Users/alex/atlas-notes', machineTitle: 'Laptop', lastActiveAt: null },
        ],
        currentDir: '/home/alex/atlas-web',
        platform: 'linux',
        showHidden: false,
        refreshing: false,
        onNavigate: vi.fn(),
        onOpenRecent: vi.fn(),
        onSelectMachine: vi.fn(),
        onToggleHidden: vi.fn(),
        onRefresh: vi.fn(),
        ...overrides,
    }
}

describe('FolderSidebar', () => {
    it('shows computers, recent projects, and places in order', () => {
        render(<FolderSidebar {...baseProps({ drives: [{ label: 'C:', path: 'C:\\' }] })} />)
        const groups = screen.getAllByRole('group').map((group) => group.getAttribute('aria-label'))
        expect(groups).toEqual(['newSession.browser.computers', 'newSession.recentProjects', 'newSession.browser.places'])
        const computers = within(screen.getByRole('group', { name: 'newSession.browser.computers' }))
        expect(computers.getByRole('button', { name: /Studio PC/ })).toHaveAttribute('aria-current', 'true')
        expect(computers.getByRole('button', { name: /Laptop/ })).toHaveTextContent('macOS')
        const recent = within(screen.getByRole('group', { name: 'newSession.recentProjects' }))
        expect(recent.getByRole('button', { name: /atlas-web/ })).toHaveTextContent('session.time.hoursAgo')
        expect(recent.getByRole('button', { name: /atlas-notes/ })).toHaveTextContent('Laptop')
        expect(screen.getByTestId('drive-shortcut-C:')).toBeInTheDocument()
    })

    it('hides computers with one machine and caps recent projects at eight', () => {
        const recentProjects = Array.from({ length: 12 }, (_, index) => ({
            machineId: 'studio', path: `/home/alex/p${index}`, machineTitle: 'Studio PC', lastActiveAt: null,
        }))
        render(<FolderSidebar {...baseProps({ machines: [studio], recentProjects })} />)
        expect(screen.queryByRole('group', { name: 'newSession.browser.computers' })).toBeNull()
        expect(within(screen.getByRole('group', { name: 'newSession.recentProjects' })).getAllByRole('button')).toHaveLength(8)
    })

    it('only navigates when a recent project is clicked, switching machines when needed', () => {
        const props = baseProps()
        render(<FolderSidebar {...props} />)
        fireEvent.click(screen.getByRole('button', { name: /atlas-web/ }))
        expect(props.onNavigate).toHaveBeenCalledWith('/home/alex/atlas-web')
        fireEvent.click(screen.getByRole('button', { name: /atlas-notes/ }))
        expect(props.onOpenRecent).toHaveBeenCalledWith('laptop', '/Users/alex/atlas-notes')
        fireEvent.click(screen.getByRole('button', { name: /^Laptop/ }))
        expect(props.onSelectMachine).toHaveBeenCalledWith('laptop')
        fireEvent.click(screen.getByRole('button', { name: /^Studio PC/ }))
        expect(props.onSelectMachine).toHaveBeenCalledTimes(1)
    })

    it('hides home outside the workspace roots and lists the roots instead', () => {
        const props = baseProps({ machines: [studio], workspaceRoots: ['/srv/team'], recentProjects: [
            { machineId: 'studio', path: '/home/alex/private', machineTitle: 'Studio PC', lastActiveAt: null },
            { machineId: 'studio', path: '/srv/team/app', machineTitle: 'Studio PC', lastActiveAt: null },
        ] })
        render(<FolderSidebar {...props} />)
        expect(screen.queryByText('newSession.shortcuts.home')).toBeNull()
        expect(screen.queryByText('private')).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: 'team' }))
        expect(props.onNavigate).toHaveBeenCalledWith('/srv/team')
    })

    it('toggles hidden items and refreshes', () => {
        const props = baseProps()
        render(<FolderSidebar {...props} />)
        const toggle = screen.getByRole('switch', { name: 'newSession.showHiddenFolders' })
        expect(toggle).toHaveAttribute('aria-checked', 'false')
        fireEvent.click(toggle)
        expect(props.onToggleHidden).toHaveBeenCalledOnce()
        fireEvent.click(screen.getByRole('button', { name: 'browse.refresh' }))
        expect(props.onRefresh).toHaveBeenCalledOnce()
    })
})

describe('FolderSidebar density', () => {
    const many = Array.from({ length: 10 }, (_, index) => ({
        machineId: 'studio', path: `/home/alex/project-${index}`, machineTitle: 'Studio PC', lastActiveAt: null,
    }))

    it('can omit computers and cap recent projects so places stay reachable', () => {
        render(<FolderSidebar {...baseProps({ recentProjects: many, showMachines: false, recentLimit: 4 })} />)
        const groups = screen.getAllByRole('group').map((group) => group.getAttribute('aria-label'))
        expect(groups).toEqual(['newSession.recentProjects', 'newSession.browser.places'])
        expect(within(screen.getByRole('group', { name: 'newSession.recentProjects' })).getAllByRole('button')).toHaveLength(4)
    })
})

describe('FolderSidebar inside FolderBrowser', () => {
    const originalMatchMedia = window.matchMedia
    const listings: Record<string, Record<string, MachineListDirectoryResponse>> = {
        studio: {
            '/home/alex': { success: true, entries: [{ name: 'atlas-web', type: 'directory', isGitRepo: true }] },
            '/home/alex/atlas-web': { success: true, entries: [{ name: 'src', type: 'directory', isGitRepo: false }] },
        },
        laptop: {
            '/Users/alex': { success: true, entries: [] },
            '/Users/alex/atlas-notes': { success: true, entries: [{ name: 'notes.md', type: 'file' }] },
        },
    }

    function setup(mobile: boolean, layout: 'half' | 'expanded' = 'half', recentProjects = baseProps().recentProjects) {
        window.matchMedia = ((query: string) => ({
            matches: mobile && query === '(max-width: 639px)',
            media: query,
            onchange: null,
            addListener() {},
            removeListener() {},
            addEventListener() {},
            removeEventListener() {},
            dispatchEvent: () => false,
        })) as typeof window.matchMedia
        const api = {
            listMachineDirectory: vi.fn(async (machineId: string, path: string) =>
                listings[machineId]?.[path] ?? { success: false, error: 'ENOENT: no such file or directory' }),
            createMachineDirectory: vi.fn(),
        } as unknown as ApiClient
        const onMachineChange = vi.fn()
        const onTargetChange = vi.fn()
        const props = {
            api,
            machines: [studio, laptop],
            targetPath: '',
            autoCandidates: { recentPaths: ['/home/alex/atlas-web'], recentProjectPaths: [] },
            recentProjects: recentProjects as Array<{ machineId: string; path: string; machineTitle: string; lastActiveAt: number | null }>,
            knownPaths: [],
            disabled: false,
            layout,
            onLayoutChange: vi.fn(),
            onTargetChange,
            onMachineChange,
        }
        const client = new QueryClient()
        const view = render(<QueryClientProvider client={client}><FolderBrowser {...props} machineId="studio" /></QueryClientProvider>)
        return {
            api, onMachineChange, onTargetChange, onLayoutChange: props.onLayoutChange,
            switchTo: (machineId: string) => view.rerender(<QueryClientProvider client={client}><FolderBrowser {...props} machineId={machineId} /></QueryClientProvider>),
        }
    }

    beforeEach(() => {
        localStorage.clear()
    })

    afterEach(() => {
        window.matchMedia = originalMatchMedia
    })

    it('switches to another machine and opens a recent project there without starting anything', async () => {
        const { onMachineChange, onTargetChange, switchTo } = setup(false)
        await screen.findByText('src')
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        fireEvent.click(screen.getByRole('button', { name: /atlas-notes/ }))
        expect(onMachineChange).toHaveBeenCalledWith('laptop', '/Users/alex/atlas-notes')
        switchTo('laptop')
        await screen.findByText('notes.md')
        expect(screen.getByTestId('folder-browser-target')).toHaveTextContent('/Users/alex/atlas-notes')
        await waitFor(() => expect(onTargetChange.mock.calls.at(-1)?.[0]).toMatchObject({ machineId: 'laptop', path: '/Users/alex/atlas-notes' }))
        expect(screen.getByTestId('folder-browser-sidebar')).toBeInTheDocument()
    })

    it('names the machine once on desktop: toolbar select, no sidebar computers, no footer suffix', async () => {
        setup(false)
        await screen.findByText('src')
        expect(screen.getByTestId('folder-browser-machine')).toBeInTheDocument()
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        const sidebar = screen.getByTestId('folder-browser-sidebar')
        expect(within(sidebar).queryByRole('group', { name: 'newSession.browser.computers' })).toBeNull()
        expect(screen.getByTestId('folder-browser-footer')).not.toHaveTextContent('Studio PC')
    })

    it('keeps computers in the phone drawer where the toolbar has no machine select', async () => {
        setup(true)
        await screen.findByText('src')
        expect(screen.queryByTestId('folder-browser-machine')).toBeNull()
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        const drawer = await screen.findByRole('dialog')
        expect(within(drawer).getByRole('group', { name: 'newSession.browser.computers' })).toBeInTheDocument()
    })

    it('caps recent projects at four in the half layout and eight when expanded', async () => {
        const many = Array.from({ length: 10 }, (_, index) => ({
            machineId: 'studio', path: `/home/alex/project-${index}`, machineTitle: 'Studio PC', lastActiveAt: null,
        }))
        const recentCount = () => within(within(screen.getByTestId('folder-browser-sidebar')).getByRole('group', { name: 'newSession.recentProjects' })).getAllByRole('button').length
        setup(false, 'half', many)
        await screen.findByText('src')
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        expect(recentCount()).toBe(4)
        const groups = within(screen.getByTestId('folder-browser-sidebar')).getAllByRole('group').map((group) => group.getAttribute('aria-label'))
        expect(groups).toEqual(['newSession.recentProjects', 'newSession.browser.places'])
        cleanup()
        setup(false, 'expanded', many)
        await screen.findByText('src')
        if (!screen.queryByTestId('folder-browser-sidebar')) fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        expect(recentCount()).toBe(8)
    })

    it('opens as a drawer on phones and closes after choosing a place', async () => {
        setup(true)
        await screen.findByText('src')
        expect(screen.queryByTestId('folder-browser-sidebar')).toBeNull()
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        const drawer = await screen.findByRole('dialog')
        expect(within(drawer).getByTestId('folder-browser-sidebar')).toBeInTheDocument()
        fireEvent.click(within(drawer).getByRole('button', { name: /newSession\.shortcuts\.home/ }))
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        await screen.findByText('atlas-web')
        expect(screen.getByTestId('folder-browser-target')).toHaveTextContent('newSession.browser.noTarget')
    })

    it('closes the drawer on Escape without collapsing the browser', async () => {
        const { onLayoutChange } = setup(true, 'expanded')
        await screen.findByText('src')
        fireEvent.click(screen.getByTestId('folder-browser-sidebar-toggle'))
        const drawer = await screen.findByRole('dialog')
        fireEvent.keyDown(drawer, { key: 'Escape' })
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(onLayoutChange).not.toHaveBeenCalled()
    })
})
