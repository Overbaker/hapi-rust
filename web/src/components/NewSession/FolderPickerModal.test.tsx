import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ApiClient } from '@/api/client'
import type { Machine, MachineListDirectoryResponse } from '@/types/api'
import { FolderPickerModal } from './FolderPickerModal'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({
        t: (key: string, params?: Record<string, string | number>) => {
            if (!params) return key
            return `${key}:${JSON.stringify(params)}`
        }
    })
}))

type MockApi = ApiClient & {
    listMachineDirectory: ReturnType<typeof vi.fn>
    createMachineDirectory?: ReturnType<typeof vi.fn>
}

function createMockApi(overrides?: {
    listMachineDirectory?: (
        machineId: string,
        path: string,
        options?: { includeHidden?: boolean }
    ) => Promise<MachineListDirectoryResponse>
    createMachineDirectory?: (
        machineId: string,
        path: string
    ) => Promise<{ success: boolean; path?: string; error?: string }>
    omitCreateMachineDirectory?: boolean
}): MockApi {
    const listMachineDirectory = vi.fn(
        overrides?.listMachineDirectory ?? (async () => ({ success: true, entries: [] }))
    )
    const api: Record<string, unknown> = {
        listMachineDirectory,
    }
    if (!overrides?.omitCreateMachineDirectory) {
        api.createMachineDirectory = vi.fn(
            overrides?.createMachineDirectory ?? (async (_machineId: string, path: string) => ({ success: true, path }))
        )
    }
    return api as unknown as MockApi
}

const linuxMachine: Machine = {
    id: 'machine-linux',
    namespace: 'default',
    seq: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    active: true,
    activeAt: Date.now(),
    metadata: {
        host: 'dev-box',
        platform: 'linux',
        happyCliVersion: '1.0.0',
        homeDir: '/root',
        happyHomeDir: '/root/.hapi',
    },
    metadataVersion: 1,
    runnerState: null,
    runnerStateVersion: 0,
}

const windowsMachine: Machine = {
    id: 'machine-win',
    namespace: 'default',
    seq: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    active: true,
    activeAt: Date.now(),
    metadata: {
        host: 'win-workstation',
        displayName: 'Windows PC',
        platform: 'win32',
        happyCliVersion: '1.0.0',
        homeDir: 'C:\\Users\\dev',
        happyHomeDir: 'C:\\Users\\dev\\.hapi',
    },
    metadataVersion: 1,
    runnerState: null,
    runnerStateVersion: 0,
}

describe('FolderPickerModal', () => {
    beforeEach(() => {
        localStorage.clear()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('strips surrounding quotes on paste from Windows "Copy as path"', async () => {
        const api = createMockApi({
            listMachineDirectory: async (_id, path) => {
                if (path === '__drives__') {
                    return { success: true, entries: [{ name: 'C:\\', type: 'directory' }, { name: 'D:\\', type: 'directory' }] }
                }
                return { success: true, entries: [] }
            }
        })

        render(
            <FolderPickerModal
                isOpen
                api={api}
                machines={[windowsMachine]}
                machineId={windowsMachine.id}
                selectedPath={'C:\\Users\\dev'}
                recentPaths={[]}
                knownPaths={[]}
                onMachineChange={vi.fn()}
                onConfirm={vi.fn()}
                onClose={vi.fn()}
            />
        )

        const input = screen.getByTestId('folder-search-input') as HTMLInputElement
        fireEvent.paste(input, {
            clipboardData: {
                getData: () => '"D:\\Projects\\my app"',
            },
        })

        expect(input.value).toBe('D:\\Projects\\my app')
    })

    it('ranks keyword search results across recent, known, and current directory folders and confirms on click', async () => {
        const onConfirm = vi.fn()
        const api = createMockApi({
            listMachineDirectory: async () => ({
                success: true,
                entries: [
                    { name: 'hapi-cli', type: 'directory', isGitRepo: true },
                    { name: 'unrelated', type: 'directory' },
                ],
            }),
        })

        render(
            <FolderPickerModal
                isOpen
                api={api}
                machines={[linuxMachine]}
                machineId={linuxMachine.id}
                selectedPath="/root"
                recentPaths={['/work/hapi-docs/notes', '/root/my-hapi']}
                knownPaths={['/root/hapi']}
                onMachineChange={vi.fn()}
                onConfirm={onConfirm}
                onClose={vi.fn()}
            />
        )

        await waitFor(() => expect(screen.getByText('hapi-cli')).toBeInTheDocument())

        const input = screen.getByTestId('folder-search-input')
        fireEvent.change(input, { target: { value: 'hapi' } })

        const items = screen.getAllByTestId('folder-suggestion-item')
        expect(items.map((el) => el.textContent)).toEqual([
            'hapi/root',
            'hapi-cli/root',
            'my-hapi/root',
            'notes/work/hapi-docs',
        ])

        fireEvent.click(items[1]!)
        expect(onConfirm).toHaveBeenCalledWith('/root/hapi-cli', linuxMachine.id)
    })

    it('completes live subdirectories via debounced listMachineDirectory and supports Tab & Enter', async () => {
        const onConfirm = vi.fn()
        const api = createMockApi({
            listMachineDirectory: async (_id, path) => {
                if (path === '/root') {
                    return {
                        success: true,
                        entries: [
                            { name: 'hapi-rust', type: 'directory', isGitRepo: true },
                            { name: 'hapi-web', type: 'directory' },
                            { name: 'other', type: 'directory' },
                            { name: 'README.md', type: 'file' },
                        ],
                    }
                }
                return { success: true, entries: [] }
            },
        })

        render(
            <FolderPickerModal
                isOpen
                api={api}
                machines={[linuxMachine]}
                machineId={linuxMachine.id}
                selectedPath=""
                recentPaths={[]}
                knownPaths={[]}
                onMachineChange={vi.fn()}
                onConfirm={onConfirm}
                onClose={vi.fn()}
            />
        )

        const input = screen.getByTestId('folder-search-input') as HTMLInputElement
        fireEvent.change(input, { target: { value: '/root/ha' } })

        await waitFor(() => {
            const suggestions = screen.getAllByTestId('folder-suggestion-item')
            expect(suggestions).toHaveLength(2)
            expect(suggestions[0]).toHaveTextContent('hapi-rust')
            expect(suggestions[1]).toHaveTextContent('hapi-web')
        })

        // ArrowDown highlights first directory suggestion (index 0 is primary create/use row)
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        fireEvent.keyDown(input, { key: 'Tab' })
        expect(input.value).toBe('/root/hapi-rust/')

        // Enter confirms the typed path
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(onConfirm).toHaveBeenCalledWith('/root/hapi-rust/', linuxMachine.id)
    })

    it('offers 1-click create-and-use row for non-existent typed path and calls createMachineDirectory', async () => {
        const onConfirm = vi.fn()
        const api = createMockApi({
            listMachineDirectory: async (_id, path) => {
                if (path === '/root') {
                    return {
                        success: true,
                        entries: [{ name: 'existing-app', type: 'directory' }],
                    }
                }
                return { success: true, entries: [] }
            },
            createMachineDirectory: async (_id, path) => ({
                success: true,
                path,
            }),
        })

        render(
            <FolderPickerModal
                isOpen
                api={api}
                machines={[linuxMachine]}
                machineId={linuxMachine.id}
                selectedPath="/root"
                recentPaths={[]}
                knownPaths={[]}
                onMachineChange={vi.fn()}
                onConfirm={onConfirm}
                onClose={vi.fn()}
            />
        )

        const input = screen.getByTestId('folder-search-input')
        fireEvent.change(input, { target: { value: '/root/brand-new-app' } })

        const createBtn = await screen.findByTestId('create-and-use-path-btn')
        expect(createBtn).toHaveTextContent('newSession.createAndUsePath:{"name":"brand-new-app"}')

        fireEvent.click(createBtn)

        await waitFor(() => {
            expect(api.createMachineDirectory).toHaveBeenCalledWith(linuxMachine.id, '/root/brand-new-app')
            expect(onConfirm).toHaveBeenCalledWith('/root/brand-new-app', linuxMachine.id)
        })
    })

    it('creates a folder inline with "+ New folder here", refreshes, and selects it', async () => {
        const onConfirm = vi.fn()
        const entries = [{ name: 'alpha', type: 'directory' as const }]
        const api = createMockApi({
            listMachineDirectory: async () => ({
                success: true,
                entries: [...entries],
            }),
            createMachineDirectory: async (_id, path) => {
                entries.push({ name: 'beta-project', type: 'directory' })
                return { success: true, path }
            },
        })

        render(
            <FolderPickerModal
                isOpen
                api={api}
                machines={[linuxMachine]}
                machineId={linuxMachine.id}
                selectedPath="/root"
                recentPaths={[]}
                knownPaths={[]}
                onMachineChange={vi.fn()}
                onConfirm={onConfirm}
                onClose={vi.fn()}
            />
        )

        await waitFor(() => expect(screen.getByText('alpha')).toBeInTheDocument())

        fireEvent.click(screen.getByTestId('new-folder-here-btn'))
        const nameInput = screen.getByTestId('new-folder-name-input')
        fireEvent.change(nameInput, { target: { value: 'beta-project' } })
        fireEvent.click(screen.getByTestId('create-folder-submit-btn'))

        await waitFor(() => {
            expect(api.createMachineDirectory).toHaveBeenCalledWith(linuxMachine.id, '/root/beta-project')
            expect(screen.getByText('beta-project')).toBeInTheDocument()
            expect(screen.getByTestId('folder-picker-selected-path')).toHaveTextContent('/root/beta-project')
        })

        fireEvent.click(screen.getByTestId('confirm-folder-btn'))
        expect(onConfirm).toHaveBeenCalledWith('/root/beta-project', linuxMachine.id)
    })

    it('renders Windows breadcrumbs and drive shortcuts, falling back when __drives__ is unsupported', async () => {
        const api = createMockApi({
            listMachineDirectory: async (_id, path) => {
                if (path === '__drives__') {
                    return { success: false, error: 'Not found' }
                }
                if (path === 'D:\\Projects\\my-app') {
                    return { success: true, entries: [{ name: 'src', type: 'directory' }] }
                }
                if (path === 'D:\\Projects') {
                    return { success: true, entries: [{ name: 'my-app', type: 'directory' }] }
                }
                if (path === 'C:\\') {
                    return { success: true, entries: [{ name: 'Users', type: 'directory' }] }
                }
                return { success: true, entries: [] }
            },
        })

        render(
            <FolderPickerModal
                isOpen
                api={api}
                machines={[windowsMachine]}
                machineId={windowsMachine.id}
                selectedPath={'D:\\Projects\\my-app'}
                recentPaths={['D:\\Projects\\my-app']}
                knownPaths={[]}
                onMachineChange={vi.fn()}
                onConfirm={vi.fn()}
                onClose={vi.fn()}
            />
        )

        await waitFor(() => expect(screen.getByText('src')).toBeInTheDocument())

        // Derived drive shortcuts from homeDir (C:) and selectedPath (D:)
        expect(screen.getByTestId('drive-shortcut-C:')).toBeInTheDocument()
        expect(screen.getByTestId('drive-shortcut-D:')).toBeInTheDocument()

        // Clickable Windows breadcrumbs
        expect(screen.getByRole('button', { name: 'Projects' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Projects' }))
        await waitFor(() => expect(screen.getByText('my-app')).toBeInTheDocument())

        // Click C: shortcut
        fireEvent.click(screen.getByTestId('drive-shortcut-C:'))
        await waitFor(() => expect(screen.getByText('Users')).toBeInTheDocument())
    })

    it('falls back cleanly when createMachineDirectory is unavailable on an older runner', async () => {
        const onConfirm = vi.fn()
        const api = createMockApi({
            omitCreateMachineDirectory: true,
            listMachineDirectory: async () => ({
                success: true,
                entries: [{ name: 'existing', type: 'directory' }],
            }),
        })

        render(
            <FolderPickerModal
                isOpen
                api={api}
                machines={[linuxMachine]}
                machineId={linuxMachine.id}
                selectedPath="/root"
                recentPaths={[]}
                knownPaths={[]}
                onMachineChange={vi.fn()}
                onConfirm={onConfirm}
                onClose={vi.fn()}
            />
        )

        const input = screen.getByTestId('folder-search-input')
        fireEvent.change(input, { target: { value: '/root/new-on-old-runner' } })

        const createBtn = await screen.findByTestId('create-and-use-path-btn')
        await act(async () => {
            fireEvent.click(createBtn)
        })

        expect(onConfirm).toHaveBeenCalledWith('/root/new-on-old-runner', linuxMachine.id)
    })

    it('closes on Escape and shows machine selector when multiple machines exist', async () => {
        const onClose = vi.fn()
        const onMachineChange = vi.fn()
        const api = createMockApi()

        render(
            <FolderPickerModal
                isOpen
                api={api}
                machines={[linuxMachine, windowsMachine]}
                machineId={linuxMachine.id}
                selectedPath="/root"
                recentPaths={[]}
                knownPaths={[]}
                onMachineChange={onMachineChange}
                onConfirm={vi.fn()}
                onClose={onClose}
            />
        )

        const machineSelect = screen.getByLabelText('newSession.machine')
        fireEvent.change(machineSelect, { target: { value: windowsMachine.id } })
        expect(onMachineChange).toHaveBeenCalledWith(windowsMachine.id)

        fireEvent.keyDown(window, { key: 'Escape' })
        expect(onClose).toHaveBeenCalledOnce()
    })

    it('surfaces an error message if inline folder creation fails', async () => {
        const api = createMockApi({
            listMachineDirectory: async () => ({
                success: true,
                entries: [{ name: 'alpha', type: 'directory' }],
            }),
            createMachineDirectory: async () => ({
                success: false,
                error: 'Permission denied',
            }),
        })

        render(
            <FolderPickerModal
                isOpen
                api={api}
                machines={[linuxMachine]}
                machineId={linuxMachine.id}
                selectedPath="/root"
                recentPaths={[]}
                knownPaths={[]}
                onMachineChange={vi.fn()}
                onConfirm={vi.fn()}
                onClose={vi.fn()}
            />
        )

        await waitFor(() => expect(screen.getByText('alpha')).toBeInTheDocument())
        fireEvent.click(screen.getByTestId('new-folder-here-btn'))
        fireEvent.change(screen.getByTestId('new-folder-name-input'), { target: { value: 'protected' } })
        fireEvent.click(screen.getByTestId('create-folder-submit-btn'))

        await waitFor(() => expect(screen.getByText('Permission denied')).toBeInTheDocument())
    })
})
