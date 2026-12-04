import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppBridgeMcpReviewResponse, AppBridgeOverview } from '@hapi/protocol/appBridge'
import { ApiError } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsAppsPage from './apps'

const api = {
    getAppBridgeOverview: vi.fn(),
    pairAppBridge: vi.fn(),
    revokeAppBridge: vi.fn(),
    updateAppBridgeSettings: vi.fn(),
    getAppBridgeMcpReview: vi.fn(),
}

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api }),
}))

const navigate = vi.fn()
vi.mock('@tanstack/react-router', () => ({
    useNavigate: () => navigate,
}))

function overview(overrides: Partial<AppBridgeOverview> = {}): AppBridgeOverview {
    return {
        tokens: [{ id: 'tok-1', label: 'Office desktop', createdAt: Date.UTC(2026, 10, 1), lastSeenAt: null }],
        endpoints: [
            {
                id: 'ep-1',
                app: 'rhino',
                appVersion: '8.0',
                pluginVersion: '0.1.0',
                machineName: 'WS-042',
                label: 'Office desktop',
                document: { id: 'doc-1', name: 'tower.3dm' },
                paused: false,
                toolCount: 12,
                connectedAt: 1,
            },
            {
                id: 'ep-2',
                app: 'revit',
                appVersion: '2025',
                pluginVersion: '0.1.0',
                machineName: 'WS-042',
                label: 'Office desktop',
                document: null,
                paused: true,
                toolCount: 8,
                connectedAt: 2,
            },
            {
                id: 'ep-3',
                app: 'mcp',
                appVersion: '0.2.0',
                pluginVersion: '0.2.0',
                machineName: 'WS-042',
                label: 'Office desktop',
                document: null,
                paused: false,
                toolCount: 4,
                connectedAt: 3,
                mcpServer: { id: 'rhinomcp', name: 'RhinoMCP', version: '0.3.1' },
            },
        ],
        settings: { rhino: { writeEnabled: true, scriptEnabled: false }, revit: { writeEnabled: false, scriptEnabled: false }, mcp: { writeEnabled: true, scriptEnabled: false } },
        isMcpReviewer: false,
        ...overrides,
    }
}

function renderPage() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <SettingsAppsPage />
            </I18nProvider>
        </QueryClientProvider>,
    )
}

function fillPairForm(code: string) {
    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: code } })
}

describe('SettingsAppsPage', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        api.getAppBridgeOverview.mockResolvedValue(overview())
    })

    afterEach(() => cleanup())

    it('lists paired workstations and connected app windows', async () => {
        renderPage()

        expect(await screen.findByText('Rhino · tower.3dm')).toBeInTheDocument()
        expect(screen.getByText('Revit · No document')).toBeInTheDocument()
        expect(screen.getByText(/Never connected/)).toBeInTheDocument()

        const rows = screen.getAllByTestId('app-bridge-endpoint')
        expect(within(rows[0]).getByText('WS-042 · Office desktop')).toBeInTheDocument()
        expect(within(rows[0]).queryByText('Paused')).not.toBeInTheDocument()
        expect(within(rows[1]).getByText('Paused')).toBeInTheDocument()

        expect(screen.getByRole('checkbox', { name: 'Allow write tools in Rhino' })).toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Allow write tools in Revit' })).not.toBeChecked()
        expect(screen.getByText(/reach the whole team/)).toBeInTheDocument()
    })

    it('shows a third-party MCP server by name and its write toggle', async () => {
        renderPage()

        const row = (await screen.findByText('MCP · RhinoMCP')).closest('[data-testid="app-bridge-endpoint"]') as HTMLElement
        expect(row).not.toBeNull()
        expect(within(row).getByText('rhinomcp 0.3.1 · WS-042 · Office desktop')).toBeInTheDocument()
        expect(row).not.toHaveTextContent('undefined')
        expect(row).not.toHaveTextContent('No document')

        expect(screen.getByRole('checkbox', { name: 'Allow write tools in MCP' })).toBeChecked()
        expect(screen.getByText(/every approved third-party MCP tool marked “write”/)).toBeInTheDocument()
    })

    it('hides the MCP tool review from users who are not hub admins', async () => {
        renderPage()
        await screen.findByText('Rhino · tower.3dm')

        expect(screen.queryByText('Third-party MCP tools')).not.toBeInTheDocument()
        expect(api.getAppBridgeMcpReview).not.toHaveBeenCalled()
    })

    it('shows reviewers a link to the MCP tool review with the pending count', async () => {
        api.getAppBridgeOverview.mockResolvedValue(overview({ isMcpReviewer: true }))
        const version = (fingerprint: string, status: 'pending' | 'approved' | 'rejected') => ({
            fingerprint, description: '', inputSchema: {}, status, serverVersions: [], firstSeenAt: 1, lastSeenAt: 1, reportedBy: [], carriedOver: false, autoApproved: false,
        })
        const review: AppBridgeMcpReviewResponse = {
            reviewerSync: { hubReviewers: ['jovian'], portal: { configured: false, reviewers: [], lastSyncAt: null, lastError: null } },
            servers: [{
                id: 'rhinomcp',
                names: ['RhinoMCP'],
                carryOverApprovals: false,
                tools: [
                    { name: 'get_document_info', versions: [version('a'.repeat(64), 'pending'), version('b'.repeat(64), 'approved')] },
                    { name: 'create_box', versions: [version('c'.repeat(64), 'pending')] },
                    { name: 'execute_python', versions: [version('d'.repeat(64), 'rejected')] },
                ],
            }],
        }
        api.getAppBridgeMcpReview.mockResolvedValue(review)
        renderPage()

        const link = await screen.findByRole('button', { name: /Third-party MCP tools/ })
        expect(await within(link).findByTestId('mcp-pending-badge')).toHaveTextContent('2 pending')
        fireEvent.click(link)
        expect(navigate).toHaveBeenCalledWith({ to: '/settings/apps/mcp-review' })
    })

    it('pairs with a 6-digit code and tells the user to confirm in the plugin panel', async () => {
        api.pairAppBridge.mockResolvedValue({ ok: true, app: 'rhino', machineName: 'WS-042' })
        renderPage()
        await screen.findByText('Rhino · tower.3dm')

        const submit = screen.getByRole('button', { name: 'Pair' })
        expect(submit).toBeDisabled()

        // Non-digits are dropped, so a pasted "123 456" still works.
        fillPairForm('123 456')
        expect(screen.getByLabelText('Pairing code')).toHaveValue('123456')
        fireEvent.change(screen.getByLabelText('Name'), { target: { value: '  Studio PC ' } })
        expect(submit).toBeEnabled()
        fireEvent.click(submit)

        await waitFor(() => expect(api.pairAppBridge).toHaveBeenCalledWith('123456', 'Studio PC'))
        const status = await screen.findByRole('status')
        expect(status).toHaveTextContent('Go back to Rhino on WS-042 and click Confirm in the AIR Bridge panel')
        expect(screen.getByLabelText('Pairing code')).toHaveValue('')
        // The overview is refetched so the workstation shows up once confirmed.
        await waitFor(() => expect(api.getAppBridgeOverview.mock.calls.length).toBeGreaterThan(1))
    })

    it('keeps the submit disabled for a short code or an empty name', async () => {
        renderPage()
        await screen.findByText('Rhino · tower.3dm')
        const submit = screen.getByRole('button', { name: 'Pair' })

        fillPairForm('12345')
        expect(submit).toBeDisabled()
        fillPairForm('123456')
        expect(submit).toBeEnabled()
        fireEvent.change(screen.getByLabelText('Name'), { target: { value: '   ' } })
        expect(submit).toBeDisabled()
    })

    it.each([
        ['an invalid or expired code', new ApiError('HTTP 404', 404, 'invalid_code'), /not found or has expired/],
        ['the rate limit', new ApiError('HTTP 429', 429, 'rate_limited'), /Too many attempts/],
        ['any other failure', new Error('boom'), /Could not pair this workstation/],
    ])('explains %s', async (_name, error, message) => {
        api.pairAppBridge.mockRejectedValue(error)
        renderPage()
        await screen.findByText('Rhino · tower.3dm')

        fillPairForm('000000')
        fireEvent.click(screen.getByRole('button', { name: 'Pair' }))

        expect(await screen.findByRole('alert')).toHaveTextContent(message)
        expect(screen.queryByRole('status')).not.toBeInTheDocument()
        // The code stays so the user can correct it.
        expect(screen.getByLabelText('Pairing code')).toHaveValue('000000')
    })

    it('revokes a workstation only after the confirm step', async () => {
        api.revokeAppBridge.mockResolvedValue(undefined)
        renderPage()

        fireEvent.click(await screen.findByRole('button', { name: 'Revoke Office desktop' }))
        expect(api.revokeAppBridge).not.toHaveBeenCalled()

        const dialog = await screen.findByRole('dialog')
        expect(dialog).toHaveTextContent('Revoke this workstation?')
        expect(dialog).toHaveTextContent('“Office desktop” will be disconnected immediately')

        api.getAppBridgeOverview.mockResolvedValue(overview({ tokens: [], endpoints: [] }))
        fireEvent.click(within(dialog).getByRole('button', { name: 'Revoke' }))

        await waitFor(() => expect(api.revokeAppBridge).toHaveBeenCalledWith('tok-1'))
        expect(await screen.findByText('No workstations paired yet.')).toBeInTheDocument()
        expect(screen.getByText('No app windows connected right now.')).toBeInTheDocument()
    })

    it('does not revoke when the confirm dialog is cancelled', async () => {
        renderPage()
        fireEvent.click(await screen.findByRole('button', { name: 'Revoke Office desktop' }))
        const dialog = await screen.findByRole('dialog')
        fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))

        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
        expect(api.revokeAppBridge).not.toHaveBeenCalled()
    })

    it('toggles write tools per app and shows the overview the hub returns', async () => {
        api.updateAppBridgeSettings.mockResolvedValue(overview({
            settings: { rhino: { writeEnabled: true, scriptEnabled: false }, revit: { writeEnabled: true, scriptEnabled: false }, mcp: { writeEnabled: true, scriptEnabled: false } },
        }))
        renderPage()

        const revit = await screen.findByRole('checkbox', { name: 'Allow write tools in Revit' })
        fireEvent.click(revit)

        await waitFor(() => expect(api.updateAppBridgeSettings).toHaveBeenCalledWith('revit', { writeEnabled: true }))
        await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Allow write tools in Revit' })).toBeChecked())
        expect(api.updateAppBridgeSettings).toHaveBeenCalledTimes(1)
    })

    it('shows a script switch per app and changes it with a warning', async () => {
        api.updateAppBridgeSettings.mockResolvedValue(overview({
            settings: {
                rhino: { writeEnabled: true, scriptEnabled: true },
                revit: { writeEnabled: false, scriptEnabled: false },
                mcp: { writeEnabled: true, scriptEnabled: false },
            },
        }))
        renderPage()

        const rhino = await screen.findByRole('checkbox', { name: 'Allow scripts in Rhino' })
        expect(rhino).not.toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Allow scripts in Revit' })).not.toBeChecked()
        expect(screen.getByRole('checkbox', { name: 'Allow scripts in MCP' })).not.toBeChecked()
        expect(screen.getAllByText(/every run is shown in the app and must be confirmed there/)).toHaveLength(3)

        fireEvent.click(rhino)
        await waitFor(() => expect(api.updateAppBridgeSettings).toHaveBeenCalledWith('rhino', { scriptEnabled: true }))
        await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Allow scripts in Rhino' })).toBeChecked())
        // Write switches are untouched by a script change.
        expect(screen.getByRole('checkbox', { name: 'Allow write tools in Revit' })).not.toBeChecked()
    })

    it('reports a load failure instead of an empty page', async () => {
        api.getAppBridgeOverview.mockRejectedValue(new ApiError('HTTP 503', 503))
        renderPage()
        expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load desktop apps.')
    })
})
