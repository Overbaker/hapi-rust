import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppBridgeOverview } from '@hapi/protocol/appBridge'
import { ApiError } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsAppsPage from './apps'

const api = {
    getAppBridgeOverview: vi.fn(),
    pairAppBridge: vi.fn(),
    revokeAppBridge: vi.fn(),
    updateAppBridgeSettings: vi.fn(),
}

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api }),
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
        ],
        settings: { rhino: { writeEnabled: true }, revit: { writeEnabled: false } },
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
        expect(status).toHaveTextContent('Go back to Rhino on WS-042 and click Confirm in the HAPI Bridge panel')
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
            settings: { rhino: { writeEnabled: true }, revit: { writeEnabled: true } },
        }))
        renderPage()

        const revit = await screen.findByRole('checkbox', { name: 'Allow write tools in Revit' })
        fireEvent.click(revit)

        await waitFor(() => expect(api.updateAppBridgeSettings).toHaveBeenCalledWith('revit', true))
        await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Allow write tools in Revit' })).toBeChecked())
        expect(api.updateAppBridgeSettings).toHaveBeenCalledTimes(1)
    })

    it('reports a load failure instead of an empty page', async () => {
        api.getAppBridgeOverview.mockRejectedValue(new ApiError('HTTP 503', 503))
        renderPage()
        expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load desktop apps.')
    })
})
