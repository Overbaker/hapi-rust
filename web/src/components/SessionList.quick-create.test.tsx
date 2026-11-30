import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

afterEach(() => cleanup())

function makeSession(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
    return {
        active: false, thinking: false, activeAt: 0, updatedAt: Date.now(), metadata: null,
        metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0, todoProgress: null,
        pendingRequestsCount: 0, pendingRequestKinds: [], pendingRequests: [], backgroundTaskCount: 0,
        futureScheduledMessageCount: 0, nextScheduledAt: null, attachedJob: null, attachedJobUpdatedAt: 0,
        model: null, effort: null, ...overrides
    }
}

function renderList(children: ReactNode) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
        <QueryClientProvider client={queryClient}>
            <ToastProvider>
                <I18nProvider>{children}</I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
}

// Active, so its folder group starts expanded (the row lives inside the open group).
const session = makeSession({
    id: 'session-1',
    active: true,
    metadata: { path: '/home/ubuntu/project', machineId: 'machine-1', name: 'Greeting', flavor: 'codex' }
})

function renderWith(onQuickCreateInDirectory?: (args: { machineId: string | null; directory: string }) => Promise<void>) {
    return renderList(
        <SessionList
            sessions={[session]}
            selectedSessionId={null}
            onSelect={vi.fn()}
            onNewSession={vi.fn()}
            onNewSessionInDirectory={vi.fn()}
            onQuickCreateInDirectory={onQuickCreateInDirectory}
            onRefresh={vi.fn()}
            isLoading={false}
            renderHeader={false}
            api={null}
        />
    )
}

describe('SessionList quick create row', () => {
    it('puts a dashed "Create new session" row first in the folder group and creates in that folder', async () => {
        let resolve!: () => void
        const onQuickCreate = vi.fn(() => new Promise<void>((r) => { resolve = r }))
        renderWith(onQuickCreate)

        const row = screen.getByTestId('session-group-quick-create')
        expect(row).toHaveTextContent('Create new session')
        expect(row.className).toContain('border-dashed')
        // First entry of the group: before the existing session row.
        const sessionRow = screen.getByText('Greeting')
        expect(row.compareDocumentPosition(sessionRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

        fireEvent.click(row)
        expect(onQuickCreate).toHaveBeenCalledWith({ machineId: 'machine-1', directory: '/home/ubuntu/project' })
        expect(row).toBeDisabled()
        expect(row).toHaveTextContent('Creating session…')
        resolve()
        await waitFor(() => expect(row).toBeEnabled())
    })

    it('shows why a quick create failed', async () => {
        renderWith(vi.fn(async () => { throw new Error('Agent claude is not installed') }))
        fireEvent.click(screen.getByTestId('session-group-quick-create'))
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not create session: Agent claude is not installed')
    })

    it('is absent when quick create is not wired', () => {
        renderWith(undefined)
        expect(screen.queryByTestId('session-group-quick-create')).toBeNull()
    })
})
