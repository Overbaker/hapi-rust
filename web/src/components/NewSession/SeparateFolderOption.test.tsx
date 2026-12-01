import { describe, expect, it, vi } from 'vitest'
import { createRef } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { isSeparateFolderAvailable, SeparateFolderOption } from './SeparateFolderOption'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({
        t: (key: string, params?: Record<string, string | number>) => params
            ? `${key}(${Object.values(params).join('|')})`
            : key,
    }),
}))

function renderOption(overrides: Partial<Parameters<typeof SeparateFolderOption>[0]> = {}) {
    const handlers = {
        onExpand: vi.fn(),
        onDismiss: vi.fn(),
        onNameChange: vi.fn(),
        onSubmit: vi.fn(),
    }
    const props = {
        visible: true,
        expanded: false,
        targetPath: 'D:\\Projects\\atlas-web',
        worktreeName: '',
        agent: 'codex',
        platform: 'win32',
        workspaceRoots: [] as string[],
        disabled: false,
        inputRef: createRef<HTMLInputElement>(),
        ...handlers,
        ...overrides,
    }
    const view = render(<SeparateFolderOption {...props} />)
    return { ...view, ...handlers, props }
}

describe('SeparateFolderOption', () => {
    it('keeps an empty fixed-height slot while unavailable', () => {
        renderOption({ visible: false })
        expect(screen.queryByTestId('separate-folder-hint')).not.toBeInTheDocument()
        expect(screen.queryByTestId('separate-folder-panel')).not.toBeInTheDocument()
        const slot = screen.getByTestId('separate-folder-hint-slot')
        expect(slot).toHaveClass('h-8')
        expect(slot).toHaveAttribute('aria-hidden', 'true')
        expect(slot.querySelector('button')).toHaveClass('opacity-0')
        expect(slot.querySelector('button')).toHaveAttribute('tabindex', '-1')
    })

    it('drops the reserved slot when space need not be reserved (phones)', () => {
        const view = renderOption({ visible: false, reserveSpace: false })
        expect(screen.queryByTestId('separate-folder-hint-slot')).toBeNull()
        view.rerender(<SeparateFolderOption {...view.props} visible />)
        expect(screen.getByTestId('separate-folder-hint')).toBeInTheDocument()
    })

    it('fades the hint in place when availability changes, keeping the slot height', () => {
        const view = renderOption()
        expect(screen.getByTestId('separate-folder-hint')).toHaveClass('opacity-100', 'duration-150', 'motion-reduce:transition-none')
        view.rerender(<SeparateFolderOption {...view.props} visible={false} />)
        const slot = screen.getByTestId('separate-folder-hint-slot')
        expect(slot).toHaveClass('h-8')
        expect(slot.querySelector('button')).toHaveClass('opacity-0')
        expect(slot.querySelector('button')).toHaveTextContent('newSession.separateFolder.hintDetail(atlas-web)')
        view.rerender(<SeparateFolderOption {...view.props} visible />)
        expect(screen.getByTestId('separate-folder-hint')).toHaveClass('opacity-100')
    })

    it('shows a single quiet hint while collapsed and expands on click', () => {
        const { onExpand } = renderOption()
        const hint = screen.getByTestId('separate-folder-hint')
        expect(hint).toHaveTextContent('newSession.separateFolder.hint')
        expect(hint).toHaveTextContent('newSession.separateFolder.hintDetail(atlas-web)')
        expect(screen.getByTestId('separate-folder')).toHaveAttribute('data-expanded', 'false')
        fireEvent.click(hint)
        expect(onExpand).toHaveBeenCalledTimes(1)
    })

    it('previews the expected sibling location and branch (P5)', () => {
        renderOption({ expanded: true, worktreeName: 'Hero Layout' })
        expect(screen.queryByTestId('separate-folder-hint')).not.toBeInTheDocument()
        const preview = screen.getByTestId('separate-folder-preview')
        expect(preview).toHaveTextContent('newSession.separateFolder.expectedLocation(D:\\Projects\\atlas-web-worktrees\\hero-layout)')
        expect(preview).toHaveTextContent('newSession.separateFolder.expectedBranch(hapi-hero-layout)')
        expect(preview).toHaveTextContent('newSession.separateFolder.suffixNote')
        expect(preview).toHaveTextContent('newSession.separateFolder.unchanged(atlas-web)')
    })

    it('previews the automatic name template when the name has no slug characters', () => {
        renderOption({ expanded: true, worktreeName: '首页改版', targetPath: '/home/me/atlas', platform: 'linux' })
        const preview = screen.getByTestId('separate-folder-preview')
        expect(preview).toHaveTextContent('expectedLocation(/home/me/atlas-worktrees/MMDD-xxxx)')
        expect(preview).toHaveTextContent('expectedBranch(hapi-MMDD-xxxx)')
    })

    it('explains that Cursor manages the folder instead of showing a path', () => {
        renderOption({ expanded: true, agent: 'cursor', worktreeName: 'x' })
        const preview = screen.getByTestId('separate-folder-preview')
        expect(preview).toHaveTextContent('newSession.separateFolder.cursorManaged')
        expect(preview).not.toHaveTextContent('expectedLocation')
    })

    it('edits the name, dismisses, and starts on a plain Enter only', () => {
        const { onNameChange, onDismiss, onSubmit } = renderOption({ expanded: true })
        const input = screen.getByTestId('separate-folder-name')
        expect(input).toHaveAttribute('aria-label', 'newSession.separateFolder.name')
        expect(input).toHaveAttribute('placeholder', 'newSession.separateFolder.namePlaceholder')
        fireEvent.change(input, { target: { value: 'hero' } })
        expect(onNameChange).toHaveBeenCalledWith('hero')

        fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
        fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
        fireEvent.keyDown(input, { key: 'Enter', repeat: true })
        fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
        fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
        expect(onSubmit).not.toHaveBeenCalled()
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(onSubmit).toHaveBeenCalledTimes(1)

        fireEvent.click(screen.getByTestId('separate-folder-dismiss'))
        expect(onDismiss).toHaveBeenCalledTimes(1)
    })
})

describe('isSeparateFolderAvailable (P6 visibility)', () => {
    const base = { agent: 'codex', targetPath: '/srv/work/app', platform: 'linux', workspaceRoots: [] as string[] }

    it.each([
        [true, true],
        [false, false],
        [null, false],
    ] as const)('isGitRepo=%s → %s', (isGitRepo, expected) => {
        expect(isSeparateFolderAvailable({ ...base, isGitRepo })).toBe(expected)
    })

    it('moves focus to the hint when the panel collapses under focus', () => {
        const view = renderOption({ expanded: true })
        screen.getByTestId('separate-folder-dismiss').focus()
        view.rerender(<SeparateFolderOption {...view.props} expanded={false} />)
        expect(document.activeElement).toBe(screen.getByTestId('separate-folder-hint'))

        view.rerender(<SeparateFolderOption {...view.props} expanded />)
        act(() => (document.activeElement as HTMLElement | null)?.blur())
        expect(document.activeElement).toBe(document.body)
        view.rerender(<SeparateFolderOption {...view.props} expanded={false} />)
        expect(document.activeElement).toBe(screen.getByTestId('separate-folder-hint'))
    })

    it('leaves focus alone when it is elsewhere on the page at collapse', () => {
        const outside = document.createElement('button')
        document.body.appendChild(outside)
        const view = renderOption({ expanded: true })
        outside.focus()
        view.rerender(<SeparateFolderOption {...view.props} expanded={false} />)
        expect(document.activeElement).toBe(outside)
        outside.remove()
    })

    it('hides the option when the expected location leaves the workspace roots', () => {
        expect(isSeparateFolderAvailable({ ...base, isGitRepo: true, workspaceRoots: ['/srv/work/app'] })).toBe(false)
        expect(isSeparateFolderAvailable({ ...base, isGitRepo: true, workspaceRoots: ['/srv/work'] })).toBe(true)
    })

    it('keeps Cursor available inside narrow roots because Cursor picks the location', () => {
        expect(isSeparateFolderAvailable({ ...base, agent: 'cursor', isGitRepo: true, workspaceRoots: ['/srv/work/app'] })).toBe(true)
    })

    it('never shows without a target', () => {
        expect(isSeparateFolderAvailable({ ...base, targetPath: '', isGitRepo: true })).toBe(false)
    })
})
