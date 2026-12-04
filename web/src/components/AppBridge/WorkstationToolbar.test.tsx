import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { AppBridgeOverview, AppBridgeTokenSummary } from '@hapi/protocol/appBridge'
import { afterEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { WorkstationToolbar } from './WorkstationToolbar'

const api = {
    getAppBridgeOverview: vi.fn(),
    pairAppBridge: vi.fn(),
}

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api }),
}))

afterEach(cleanup)

it('lists paired workstations without open app windows and refreshes after pairing from the toolbar', async () => {
    const tokens: AppBridgeTokenSummary[] = [
        { id: 'office', label: 'Office desktop', createdAt: 1, lastSeenAt: null },
    ]
    api.getAppBridgeOverview.mockImplementation(async (): Promise<AppBridgeOverview> => ({
        tokens: [...tokens],
        endpoints: [],
        settings: {
            rhino: { writeEnabled: true, scriptEnabled: false },
            revit: { writeEnabled: false, scriptEnabled: false },
            mcp: { writeEnabled: true, scriptEnabled: false },
        },
        isMcpReviewer: false,
    }))
    api.pairAppBridge.mockResolvedValue({ ok: true, app: 'rhino', machineName: 'STUDIO' })
    render(
        <QueryClientProvider client={new QueryClient()}>
            <I18nProvider>
                <WorkstationToolbar />
            </I18nProvider>
        </QueryClientProvider>,
    )

    expect(api.getAppBridgeOverview).not.toHaveBeenCalled()
    const listButton = screen.getByRole('button', { name: 'Paired workstations' })
    fireEvent.click(listButton)
    const list = screen.getByRole('dialog', { name: 'Paired workstations' })
    expect(await within(list).findByText('Office desktop')).toBeInTheDocument()

    const pairButton = screen.getByRole('button', { name: 'Pair a workstation' })
    fireEvent.click(pairButton)
    const dialog = screen.getByRole('dialog', { name: 'Pair a workstation' })
    expect(list).not.toBeInTheDocument()
    fireEvent.change(within(dialog).getByLabelText('Pairing code'), { target: { value: '123456' } })
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Studio desktop' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pair' }))

    expect(await within(dialog).findByRole('status')).toHaveTextContent('click Confirm in the AIR Bridge panel')
    expect(api.pairAppBridge).toHaveBeenCalledWith('123456', 'Studio desktop')

    // The plugin issues the workstation token after the user confirms there.
    tokens.push({ id: 'studio', label: 'Studio desktop', createdAt: 2, lastSeenAt: null })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(pairButton).toHaveFocus())
    fireEvent.click(listButton)
    const updatedList = screen.getByRole('dialog', { name: 'Paired workstations' })
    expect(await within(updatedList).findByText('Studio desktop')).toBeInTheDocument()
    expect(within(updatedList).getAllByRole('listitem')).toHaveLength(2)
})
