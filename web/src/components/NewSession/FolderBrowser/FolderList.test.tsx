import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { useState } from 'react'
import type { MachineDirectoryEntry } from '@/types/api'
import { int, mulberry32, pick, string } from '@/test/seededRandom'
import { FolderList as IndexedFolderList, useFolderListingIndex, type FolderListProps as IndexedFolderListProps } from './FolderList'
import { DirectoryListError } from './folderBrowserQueries'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({
        t: (key: string, params?: Record<string, string | number>) => params ? `${key}:${JSON.stringify(params)}` : key,
    }),
}))

const scrollHeightDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')
const clientHeightDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')
let measuredHeight = 0

beforeAll(() => {
    Object.defineProperty(Element.prototype, 'scrollHeight', {
        configurable: true,
        get(this: Element) {
            return this.getAttribute('data-testid') === 'folder-browser-scroller' ? 10_000_000 : 0
        },
    })
    Object.defineProperty(Element.prototype, 'clientHeight', {
        configurable: true,
        get(this: Element) {
            return this.getAttribute('data-testid') === 'folder-browser-scroller' ? measuredHeight : 0
        },
    })
    Element.prototype.scrollTo = function scrollTo(this: Element, options?: ScrollToOptions | number) {
        const top = typeof options === 'number' ? options : options?.top ?? 0
        Object.defineProperty(this, 'scrollTop', { value: top, writable: true, configurable: true })
        this.dispatchEvent(new Event('scroll'))
    } as Element['scrollTo']
})

afterAll(() => {
    if (scrollHeightDescriptor) Object.defineProperty(Element.prototype, 'scrollHeight', scrollHeightDescriptor)
    if (clientHeightDescriptor) Object.defineProperty(Element.prototype, 'clientHeight', clientHeightDescriptor)
})

afterEach(() => {
    vi.useRealTimers()
    measuredHeight = 0
})

const ENTRIES: MachineDirectoryEntry[] = [
    { name: 'package.json', type: 'file', modified: Date.now() - 3_600_000 },
    { name: 'docs', type: 'directory', modified: Date.now() - 2 * 86_400_000 },
    { name: 'src', type: 'directory', isGitRepo: true },
    { name: 'README.md', type: 'file' },
    { name: 'tests', type: 'directory' },
]

type FolderListProps = Omit<IndexedFolderListProps, 'listingIndex'> & { entries: readonly MachineDirectoryEntry[] }

function FolderList({ entries, ...props }: FolderListProps) {
    const listingIndex = useFolderListingIndex(entries, props.directory, props.platform)
    return <IndexedFolderList {...props} listingIndex={listingIndex} />
}

function baseProps(overrides: Partial<FolderListProps> = {}): FolderListProps {
    return {
        entries: ENTRIES,
        directory: '/repo',
        platform: 'linux',
        folderName: 'repo',
        selectedPath: null,
        isLoading: false,
        isPlaceholder: false,
        error: null,
        coarsePointer: false,
        showHeader: false,
        showNewFolderRow: true,
        canCreateFolder: true,
        newFolder: { open: false, busy: false, error: null },
        disabled: false,
        onSelect: vi.fn(),
        onEnter: vi.fn(),
        onBack: vi.fn(),
        onPrefetch: vi.fn(),
        onRetry: vi.fn(),
        onOpenNewFolder: vi.fn(),
        onCancelNewFolder: vi.fn(),
        onCreateFolder: vi.fn(),
        ...overrides,
    }
}

it('keeps one normalized index while the selection changes', () => {
    const entries = Array.from({ length: 10_000 }, (_, index) => ({
        name: `Item-${index}`, type: 'directory' as const,
    }))
    const { result, rerender } = renderHook(({ selected }: { selected: string }) => {
        const listing = useFolderListingIndex(entries, 'C:\\Projects', 'win32')
        return { listing, index: listing.indexByKey.get(selected) }
    }, { initialProps: { selected: 'c:/projects/item-1' } })
    const listing = result.current.listing
    expect(result.current.index).toBe(1)
    rerender({ selected: 'c:/projects/item-9999' })
    expect(result.current.index).toBe(9999)
    expect(result.current.listing).toBe(listing)
})

function Harness(props: Partial<FolderListProps> & { onSelectSpy?: (path: string | null) => void }) {
    const [selectedPath, setSelectedPath] = useState<string | null>(props.selectedPath ?? null)
    return (
        <FolderList
            {...baseProps(props)}
            selectedPath={selectedPath}
            onSelect={(path) => {
                props.onSelectSpy?.(path)
                setSelectedPath(path)
            }}
        />
    )
}

const rows = () => screen.getAllByTestId('folder-row')
const row = (path: string) => rows().find((element) => element.dataset.path === path)!
const list = () => screen.getByTestId('folder-browser-list')

describe('FolderList', () => {
    it('lists folders first in server order, dims files, and shows Git and modified columns', () => {
        render(<FolderList {...baseProps()} />)
        expect(rows().map((element) => element.dataset.path)).toEqual([
            '/repo/docs', '/repo/src', '/repo/tests', '/repo/package.json', '/repo/README.md',
        ])
        expect(row('/repo/package.json')).toHaveAttribute('aria-disabled', 'true')
        expect(row('/repo/package.json').dataset.kind).toBe('file')
        expect(row('/repo/src')).toHaveTextContent('Git')
        expect(row('/repo/docs')).toHaveTextContent('session.time.daysAgo')
        expect(row('/repo/tests')).toHaveTextContent('—')
        expect(list()).toHaveAttribute('aria-label', 'newSession.browser.listLabel:{"name":"repo"}')
    })

    it('selects on click, enters on double-click, and clears on file or empty-area clicks', () => {
        const props = baseProps()
        render(<FolderList {...props} />)
        fireEvent.click(row('/repo/src'))
        expect(props.onSelect).toHaveBeenLastCalledWith('/repo/src')
        fireEvent.doubleClick(row('/repo/src'))
        expect(props.onEnter).toHaveBeenCalledWith('/repo/src')
        fireEvent.click(row('/repo/README.md'))
        expect(props.onSelect).toHaveBeenLastCalledWith(null)
        fireEvent.doubleClick(row('/repo/README.md'))
        expect(props.onEnter).toHaveBeenCalledTimes(1)
        fireEvent.click(list())
        expect(props.onSelect).toHaveBeenLastCalledWith(null)
    })

    it('moves between folders with the keyboard and enters or leaves them', () => {
        const onEnter = vi.fn()
        const onBack = vi.fn()
        const onSelectSpy = vi.fn()
        render(<Harness onEnter={onEnter} onBack={onBack} onSelectSpy={onSelectSpy} />)
        const listbox = list()
        fireEvent.keyDown(listbox, { key: 'ArrowDown' })
        expect(onSelectSpy).toHaveBeenLastCalledWith('/repo/docs')
        expect(listbox.getAttribute('aria-activedescendant')).toBe(row('/repo/docs').id)
        fireEvent.keyDown(listbox, { key: 'End' })
        expect(onSelectSpy).toHaveBeenLastCalledWith('/repo/tests')
        fireEvent.keyDown(listbox, { key: 'ArrowDown' })
        expect(onSelectSpy).toHaveBeenLastCalledWith('/repo/tests')
        expect(row('/repo/tests')).toHaveAttribute('aria-selected', 'true')
        fireEvent.keyDown(listbox, { key: 'Home' })
        expect(onSelectSpy).toHaveBeenLastCalledWith('/repo/docs')
        fireEvent.keyDown(listbox, { key: 'PageDown' })
        expect(onSelectSpy).toHaveBeenLastCalledWith('/repo/tests')
        fireEvent.keyDown(listbox, { key: 'Enter' })
        expect(onEnter).toHaveBeenLastCalledWith('/repo/tests')
        fireEvent.keyDown(listbox, { key: 'ArrowRight' })
        expect(onEnter).toHaveBeenCalledTimes(2)
        fireEvent.keyDown(listbox, { key: 'Backspace' })
        fireEvent.keyDown(listbox, { key: 'ArrowLeft' })
        expect(onBack).toHaveBeenCalledTimes(2)
        fireEvent.keyDown(listbox, { key: 'Enter', ctrlKey: true })
        expect(onEnter).toHaveBeenCalledTimes(2)
    })

    it('jumps to folders by type-ahead and resets the buffer after 500ms', () => {
        vi.useFakeTimers()
        const onSelectSpy = vi.fn()
        render(<Harness onSelectSpy={onSelectSpy} entries={[
            { name: 'alpha', type: 'directory' },
            { name: 'beta', type: 'directory' },
            { name: 'bravo', type: 'directory' },
            { name: 'brief.txt', type: 'file' },
        ]} />)
        const listbox = list()
        fireEvent.keyDown(listbox, { key: 'b' })
        expect(onSelectSpy).toHaveBeenLastCalledWith('/repo/beta')
        fireEvent.keyDown(listbox, { key: 'r' })
        expect(onSelectSpy).toHaveBeenLastCalledWith('/repo/bravo')
        vi.advanceTimersByTime(600)
        fireEvent.keyDown(listbox, { key: 'a' })
        expect(onSelectSpy).toHaveBeenLastCalledWith('/repo/alpha')
    })

    it('enters on touch via the trailing target or a second tap without relying on double-click', () => {
        const onEnter = vi.fn()
        const onSelectSpy = vi.fn()
        render(<Harness coarsePointer onEnter={onEnter} onSelectSpy={onSelectSpy} />)
        expect(row('/repo/src').style.height).toBe('44px')
        fireEvent.pointerDown(row('/repo/src'), { pointerType: 'touch' })
        fireEvent.click(row('/repo/src'))
        expect(onSelectSpy).toHaveBeenLastCalledWith('/repo/src')
        expect(onEnter).not.toHaveBeenCalled()
        fireEvent.doubleClick(row('/repo/src'))
        expect(onEnter).not.toHaveBeenCalled()
        fireEvent.click(row('/repo/src'))
        expect(onEnter).toHaveBeenCalledWith('/repo/src')
        const enterTarget = row('/repo/docs').querySelector('[data-action="enter"]')!
        fireEvent.click(enterTarget)
        expect(onEnter).toHaveBeenLastCalledWith('/repo/docs')
    })

    it('prefetches a folder after hovering it for 150ms', () => {
        vi.useFakeTimers()
        const props = baseProps()
        render(<FolderList {...props} />)
        fireEvent.mouseOver(row('/repo/docs'))
        vi.advanceTimersByTime(100)
        fireEvent.mouseOver(row('/repo/src'))
        vi.advanceTimersByTime(149)
        expect(props.onPrefetch).not.toHaveBeenCalled()
        vi.advanceTimersByTime(1)
        expect(props.onPrefetch).toHaveBeenCalledExactlyOnceWith('/repo/src')
        fireEvent.mouseOver(row('/repo/README.md'))
        vi.advanceTimersByTime(500)
        expect(props.onPrefetch).toHaveBeenCalledTimes(1)
    })

    it('shows skeleton rows, errors with retry, empty folders, and dims placeholder rows after 120ms', () => {
        vi.useFakeTimers()
        const props = baseProps({ entries: [], isLoading: true })
        const { rerender, container } = render(<FolderList {...props} />)
        expect(container.querySelectorAll('[aria-hidden="true"] .animate-pulse').length).toBe(24)
        expect(screen.queryByTestId('folder-browser-new-folder-row')).toBeNull()

        rerender(<FolderList {...props} isLoading={false} error={new DirectoryListError('ENOENT: no such file or directory')} />)
        expect(screen.getByRole('alert')).toHaveTextContent('newSession.browser.notFound')
        fireEvent.click(screen.getByRole('button', { name: 'button.retry' }))
        expect(props.onRetry).toHaveBeenCalledOnce()
        rerender(<FolderList {...props} isLoading={false} error={new DirectoryListError('EACCES: permission denied')} />)
        expect(screen.getByRole('alert')).toHaveTextContent('newSession.browser.noPermission')
        rerender(<FolderList {...props} isLoading={false} error={new DirectoryListError('runner offline')} />)
        expect(screen.getByRole('alert')).toHaveTextContent('runner offline')

        rerender(<FolderList {...props} isLoading={false} />)
        expect(screen.getByText('newSession.browser.empty')).toBeInTheDocument()

        rerender(<FolderList {...props} entries={ENTRIES} isLoading={false} isPlaceholder />)
        expect(screen.queryByTestId('folder-browser-loading-bar')).toBeNull()
        act(() => {
            vi.advanceTimersByTime(130)
        })
        expect(screen.getByTestId('folder-browser-loading-bar')).toHaveAttribute('aria-hidden', 'true')
        expect(screen.getByTestId('folder-browser-loading-bar')).not.toHaveAttribute('role')
        expect(screen.getByTestId('folder-browser-loading-bar')).not.toHaveAttribute('aria-busy')
        expect(list()).toHaveAttribute('aria-busy', 'true')
        expect(row('/repo/src').parentElement).toHaveClass('opacity-60')
        fireEvent.click(row('/repo/src'))
        expect(props.onSelect).not.toHaveBeenCalled()
    })

    it('takes the list out of the tab order while an error is shown so Tab reaches Retry', () => {
        const props = baseProps({ entries: [] })
        const { rerender } = render(<FolderList {...props} />)
        expect(list()).toHaveAttribute('tabindex', '0')
        rerender(<FolderList {...props} error={new DirectoryListError('ENOENT: no such file or directory')} />)
        expect(list()).toHaveAttribute('tabindex', '-1')
        const focusable = [...document.querySelectorAll<HTMLElement>('button, [tabindex]')]
            .filter((element) => element.tabIndex >= 0 && !element.hasAttribute('disabled'))
        expect(focusable).toEqual([screen.getByRole('button', { name: 'button.retry' })])
        rerender(<FolderList {...props} />)
        expect(list()).toHaveAttribute('tabindex', '0')
    })

    it('makes the list inert behind the error overlay and moves its focus to Retry', () => {
        const props = baseProps({ selectedPath: '/repo/src' })
        const { rerender } = render(<FolderList {...props} />)
        list().focus()
        expect(list()).toHaveFocus()
        rerender(<FolderList {...props} error={new DirectoryListError('runner offline')} />)
        expect(list()).toHaveAttribute('inert')
        expect(screen.getByRole('button', { name: 'button.retry' })).toHaveFocus()
        fireEvent.keyDown(list(), { key: 'Enter' })
        fireEvent.keyDown(list(), { key: 'ArrowDown' })
        fireEvent.keyDown(list(), { key: 'Backspace' })
        expect(props.onEnter).not.toHaveBeenCalled()
        expect(props.onSelect).not.toHaveBeenCalled()
        expect(props.onBack).not.toHaveBeenCalled()
        rerender(<FolderList {...props} />)
        expect(list()).not.toHaveAttribute('inert')
    })

    it('renders the list-end new-folder row quietly and only when enabled', () => {
        const view = render(<FolderList {...baseProps()} />)
        const row = screen.getByTestId('folder-browser-new-folder-row')
        expect(row).toHaveClass('text-[var(--app-hint)]', 'hover:text-[var(--app-link)]')
        view.rerender(<FolderList {...baseProps({ showNewFolderRow: false })} />)
        expect(screen.queryByTestId('folder-browser-new-folder-row')).toBeNull()
    })

    it('opens the inline new-folder input from the list end and submits the name', () => {
        const props = baseProps()
        const { rerender } = render(<FolderList {...props} />)
        fireEvent.click(screen.getByTestId('folder-browser-new-folder-row'))
        expect(props.onOpenNewFolder).toHaveBeenCalledOnce()
        expect(props.onSelect).not.toHaveBeenCalled()
        expect(screen.getByTestId('folder-browser-new-folder-row')).toHaveTextContent('newSession.browser.newFolderIn:{"name":"repo"}')

        rerender(<FolderList {...props} newFolder={{ open: true, busy: false, error: 'Permission denied' }} />)
        const input = screen.getByTestId('new-folder-name-input')
        expect(input).toHaveFocus()
        expect(screen.queryByTestId('folder-browser-new-folder-row')).toBeNull()
        expect(screen.getByText('Permission denied')).toBeInTheDocument()
        expect(screen.getByTestId('create-folder-submit-btn')).toBeDisabled()
        fireEvent.change(input, { target: { value: 'demo' } })
        fireEvent.click(screen.getByTestId('create-folder-submit-btn'))
        expect(props.onCreateFolder).toHaveBeenCalledWith('demo')
    })

    it('P3: files never become the selection or an entered folder', () => {
        for (let seed = 1; seed <= 40; seed++) {
            const random = mulberry32(seed)
            const entries: MachineDirectoryEntry[] = Array.from({ length: int(random, 1, 14) }, (_, index) => ({
                name: `${string(random, 'abcxyz', int(random, 1, 4))}-${index}`,
                type: pick(random, ['directory', 'file', 'other'] as const),
            }))
            const files = new Set(entries.filter((entry) => entry.type !== 'directory').map((entry) => `/p/${entry.name}`))
            const selections: Array<string | null> = []
            const onEnter = vi.fn()
            const { unmount } = render(
                <Harness directory="/p" entries={entries} onEnter={onEnter} onSelectSpy={(path) => selections.push(path)} coarsePointer={random() < 0.3} />
            )
            for (let step = 0; step < 12; step++) {
                const target = pick(random, rows())
                const op = pick(random, ['click', 'dblclick', 'Enter', 'ArrowRight', 'ArrowDown', 'ArrowUp', 'End', 'type'] as const)
                if (op === 'click') fireEvent.click(target)
                else if (op === 'dblclick') fireEvent.doubleClick(target)
                else if (op === 'type') fireEvent.keyDown(list(), { key: string(random, 'abcxyz', 1) })
                else fireEvent.keyDown(list(), { key: op })
            }
            for (const path of selections) expect(path === null || !files.has(path)).toBe(true)
            for (const [path] of onEnter.mock.calls) expect(files.has(path as string)).toBe(false)
            unmount()
        }
    })

    function checkWindow(limit: (rendered: number) => void) {
        const random = mulberry32(10)
        for (const count of [0, 1, 59, 61, 2_000, 5_001, 20_000, int(random, 100, 20_000)]) {
            const entries: MachineDirectoryEntry[] = Array.from({ length: count }, (_, index) => ({
                name: `item-${String(index).padStart(5, '0')}`,
                type: random() < 0.85 ? 'directory' : 'file',
            }))
            const folders = entries.filter((entry) => entry.type === 'directory').map((entry) => `/big/${entry.name}`)
            const ordered = [...folders, ...entries.filter((entry) => entry.type !== 'directory').map((entry) => `/big/${entry.name}`)]
            const onSelectSpy = vi.fn()
            const { unmount } = render(<Harness directory="/big" entries={entries} onSelectSpy={onSelectSpy} />)
            const rendered = () => screen.queryAllByTestId('folder-row')
            const assertWindow = () => {
                limit(rendered().length)
                const indices = rendered().map((element) => Number(element.dataset.index))
                expect(indices).toEqual(indices.map((_, i) => indices[0]! + i))
                for (const element of rendered()) expect(element.dataset.path).toBe(ordered[Number(element.dataset.index)])
            }
            assertWindow()
            if (count > 0) expect(rendered().length).toBeGreaterThan(0)
            expect(screen.queryByText(/newSession\.browser\.largeFolder/) !== null).toBe(count > 5000)

            if (folders.length) {
                fireEvent.keyDown(list(), { key: 'End' })
                expect(onSelectSpy).toHaveBeenLastCalledWith(folders.at(-1))
                expect(rendered().some((element) => element.dataset.path === folders.at(-1))).toBe(true)
                assertWindow()

                const middle = Math.floor(folders.length / 2)
                fireEvent.keyDown(list(), { key: 'Home' })
                for (let i = 0; i < Math.min(middle, 3); i++) fireEvent.keyDown(list(), { key: 'PageDown' })
                assertWindow()

                fireEvent.keyDown(list(), { key: 'Home' })
                const steps = int(random, 0, Math.min(40, folders.length - 1))
                for (let i = 0; i < steps; i++) fireEvent.keyDown(list(), { key: 'ArrowDown' })
                expect(onSelectSpy).toHaveBeenLastCalledWith(folders[steps])
                expect(rendered().some((element) => element.dataset.path === folders[steps])).toBe(true)
                expect(list().getAttribute('aria-activedescendant')).toBe(rendered().find((element) => element.dataset.path === folders[steps])!.id)
            }
            unmount()
        }
    }

    it('P10: renders at most 60 rows before the list can be measured', () => {
        checkWindow((rendered) => expect(rendered).toBeLessThanOrEqual(60))
    }, 20_000)

    it('P10: renders the visible rows plus 8 per side once measured, keeping every folder reachable', () => {
        measuredHeight = 10 * 36
        checkWindow((rendered) => expect(rendered).toBeLessThanOrEqual(10 + 1 + 16))
    }, 20_000)

    it('restores the selected row after a cached Backspace even when its index is unchanged', () => {
        const entries: MachineDirectoryEntry[] = Array.from({ length: 300 }, (_, index) => ({
            name: `item-${String(index).padStart(3, '0')}`,
            type: 'directory',
        }))
        const props = baseProps({ entries, directory: '/p/item-150', selectedPath: '/p/item-150/item-150' })
        const { rerender } = render(<FolderList {...props} />)
        expect(row('/p/item-150/item-150')).toBeDefined()
        fireEvent.keyDown(list(), { key: 'Home' })
        expect(rows().some((element) => element.dataset.path === '/p/item-150/item-150')).toBe(false)
        rerender(<FolderList {...props} directory="/p" selectedPath="/p/item-150" />)
        expect(row('/p/item-150')).toHaveAttribute('aria-selected', 'true')
        expect(list().getAttribute('aria-activedescendant')).toBe(row('/p/item-150').id)

        rerender(<FolderList {...props} directory="/q" selectedPath="/q/item-150" />)
        expect(row('/q/item-150')).toHaveAttribute('aria-selected', 'true')
        expect(list().getAttribute('aria-activedescendant')).toBe(row('/q/item-150').id)
    })

    it('keeps only options inside the listbox and points aria-activedescendant at mounted rows', () => {
        render(<FolderList {...baseProps({ entries: [] })} />)
        const listbox = list()
        expect(within(listbox).queryByTestId('folder-browser-new-folder-row')).toBeNull()
        expect(within(listbox).queryByText('newSession.browser.empty')).toBeNull()
        expect(screen.getByTestId('folder-browser-new-folder-row')).toBeInTheDocument()
        expect(screen.getByText('newSession.browser.empty')).toBeInTheDocument()
        expect(listbox.getAttribute('aria-activedescendant')).toBeNull()
    })
})
