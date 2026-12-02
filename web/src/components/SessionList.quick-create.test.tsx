import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { AgentAvailabilityEntry } from '@hapi/protocol'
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

type QuickCreate = (args: { machineId: string | null; directory: string; agent?: string }) => Promise<void>

function renderWith(onQuickCreateInDirectory?: QuickCreate, api: unknown = null) {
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
            api={api as never}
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
        expect(screen.getByTestId('session-group-quick-create-box').className).toContain('border-dashed')
        // First entry of the group: before the existing session row.
        const sessionRow = screen.getByText('Greeting')
        expect(row.compareDocumentPosition(sessionRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

        fireEvent.click(row)
        // Without a confirmed agent, the callback can open the ordinary form.
        expect(onQuickCreate).toHaveBeenCalledWith({ machineId: 'machine-1', directory: '/home/ubuntu/project', agent: undefined })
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

    function apiWithAvailability(agents: AgentAvailabilityEntry[]) {
        return { getMachineAgentAvailability: vi.fn(async () => ({ agents })) }
    }

    const icons = () => screen.queryAllByTestId(/^session-group-quick-create-(?!box$)/)
        .map((el) => el.getAttribute('data-testid')!.replace('session-group-quick-create-', ''))

    it('shows available creatable agents without requiring account or quota information', async () => {
        const api = apiWithAvailability([
            { agent: 'claude', available: false, reason: 'not_found' },
            { agent: 'codex', available: true },
            { agent: 'pi', available: true },
            { agent: 'gemini', available: true }
        ])
        renderWith(vi.fn(async () => {}), api)
        await screen.findByTestId('session-group-quick-create-codex')
        expect(api.getMachineAgentAvailability).toHaveBeenCalledWith('machine-1')
        expect(icons()).toEqual(['codex', 'pi'])
    })

    it('leaves agent selection to the form when the availability check fails', async () => {
        const onQuickCreate = vi.fn(async () => {})
        const api = apiWithAvailability([{ agent: 'codex', available: true }])
        api.getMachineAgentAvailability.mockRejectedValue(new Error('Runner unavailable'))
        renderWith(onQuickCreate, api)
        await waitFor(() => expect(api.getMachineAgentAvailability).toHaveBeenCalled())
        expect(icons()).toEqual([])
        fireEvent.click(screen.getByTestId('session-group-quick-create'))
        expect(onQuickCreate).toHaveBeenCalledWith({ machineId: 'machine-1', directory: '/home/ubuntu/project', agent: undefined })
    })

    it('creates with the clicked agent; the box uses Codex when it is available', async () => {
        const onQuickCreate = vi.fn(async () => {})
        renderWith(onQuickCreate, apiWithAvailability([
            { agent: 'claude', available: true },
            { agent: 'codex', available: true }
        ]))
        const claude = await screen.findByTestId('session-group-quick-create-claude')
        expect(claude).toHaveAttribute('aria-label', 'Create Claude session')
        fireEvent.click(claude)
        expect(onQuickCreate).toHaveBeenLastCalledWith({ machineId: 'machine-1', directory: '/home/ubuntu/project', agent: 'claude' })
        await waitFor(() => expect(screen.getByTestId('session-group-quick-create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('session-group-quick-create'))
        expect(onQuickCreate).toHaveBeenLastCalledWith({ machineId: 'machine-1', directory: '/home/ubuntu/project', agent: 'codex' })
    })

    it('uses the only available agent for the box when Codex is unavailable', async () => {
        const onQuickCreate = vi.fn(async () => {})
        renderWith(onQuickCreate, apiWithAvailability([
            { agent: 'codex', available: false, reason: 'not_found' },
            { agent: 'agy', available: true }
        ]))
        await screen.findByTestId('session-group-quick-create-agy')
        fireEvent.click(screen.getByTestId('session-group-quick-create'))
        expect(onQuickCreate).toHaveBeenCalledWith({ machineId: 'machine-1', directory: '/home/ubuntu/project', agent: 'agy' })
    })
})
