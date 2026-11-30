import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppBridgeEndpointSummary, AppBridgeSessionTargetsResponse } from '@hapi/protocol/appBridge'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { AppTargetSelector } from './AppTargetSelector'

function endpoint(id: string, name: string | null, overrides: Partial<AppBridgeEndpointSummary> = {}): AppBridgeEndpointSummary {
    return {
        id,
        app: 'rhino',
        appVersion: '8',
        pluginVersion: '0.1.0',
        machineName: 'WS-042',
        label: 'Office desktop',
        document: name ? { id: `doc-${id}`, name } : null,
        paused: false,
        toolCount: 3,
        connectedAt: 1,
        ...overrides,
    }
}

const tower = endpoint('ep-tower', 'tower.3dm')
const podium = endpoint('ep-podium', 'podium.3dm')
const revit = endpoint('ep-revit', null, { app: 'revit', paused: true })

const getSessionAppTargets = vi.fn()
const setSessionAppTargets = vi.fn()
const api = { getSessionAppTargets, setSessionAppTargets } as unknown as ApiClient

function targets(endpointIds: string[], endpoints = [tower, podium, revit]): AppBridgeSessionTargetsResponse {
    return { endpointIds, endpoints }
}

function renderSelector() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <AppTargetSelector api={api} sessionId="session-1" />
            </I18nProvider>
        </QueryClientProvider>,
    )
}

describe('AppTargetSelector', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        localStorage.clear()
        // The hub answers a PUT with the stored targets.
        setSessionAppTargets.mockImplementation(async (_sessionId: string, endpointIds: string[]) => targets(endpointIds))
    })

    afterEach(() => cleanup())

    it('renders nothing when no app window is connected and the session has no target', async () => {
        getSessionAppTargets.mockResolvedValue(targets([], []))
        renderSelector()
        await waitFor(() => expect(getSessionAppTargets).toHaveBeenCalledWith('session-1'))
        expect(screen.queryByTestId('app-target-selector')).not.toBeInTheDocument()
    })

    it('renders nothing when the hub does not support the feature', async () => {
        getSessionAppTargets.mockRejectedValue(new Error('HTTP 404'))
        renderSelector()
        await waitFor(() => expect(getSessionAppTargets).toHaveBeenCalled())
        expect(screen.queryByTestId('app-target-selector')).not.toBeInTheDocument()
    })

    it('shows the automatic state and selects a single window', async () => {
        getSessionAppTargets.mockResolvedValue(targets([]))
        renderSelector()

        const button = await screen.findByTestId('app-target-selector')
        expect(button).toHaveAccessibleName('Desktop app: Automatic')

        fireEvent.click(button)
        expect(screen.getByRole('menuitemradio', { name: /Automatic/ })).toHaveAttribute('aria-checked', 'true')
        expect(screen.getByRole('menuitemradio', { name: /Revit · No document/ })).toHaveTextContent('Paused')

        fireEvent.click(screen.getByRole('menuitemradio', { name: /Rhino · tower\.3dm/ }))

        await waitFor(() => expect(setSessionAppTargets).toHaveBeenCalledWith('session-1', ['ep-tower']))
        await waitFor(() => expect(button).toHaveAccessibleName('Desktop app: Rhino · tower.3dm'))
        // Single-select closes the menu after a pick.
        expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    })

    it('replaces the target in single-select mode', async () => {
        getSessionAppTargets.mockResolvedValue(targets(['ep-tower']))
        renderSelector()

        fireEvent.click(await screen.findByTestId('app-target-selector'))
        expect(screen.getByRole('menuitemradio', { name: /Rhino · tower\.3dm/ })).toHaveAttribute('aria-checked', 'true')
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Rhino · podium\.3dm/ }))

        await waitFor(() => expect(setSessionAppTargets).toHaveBeenCalledWith('session-1', ['ep-podium']))
    })

    it('adds a second window once multi-select is turned on', async () => {
        getSessionAppTargets.mockResolvedValue(targets(['ep-tower']))
        renderSelector()

        const button = await screen.findByTestId('app-target-selector')
        fireEvent.click(button)
        fireEvent.click(screen.getByRole('checkbox', { name: 'Select more than one' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Rhino · podium\.3dm/ }))

        await waitFor(() => expect(setSessionAppTargets).toHaveBeenCalledWith('session-1', ['ep-tower', 'ep-podium']))
        await waitFor(() => expect(button).toHaveAccessibleName('Desktop app: Rhino · tower.3dm +1'))
        // Multi-select keeps the menu open for further picks.
        expect(screen.getByRole('menu')).toBeInTheDocument()

        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Rhino · tower\.3dm/ }))
        await waitFor(() => expect(setSessionAppTargets).toHaveBeenLastCalledWith('session-1', ['ep-podium']))
    })

    it('returns to automatic from the none option', async () => {
        getSessionAppTargets.mockResolvedValue(targets(['ep-tower', 'ep-podium']))
        renderSelector()

        const button = await screen.findByTestId('app-target-selector')
        fireEvent.click(button)
        // Two targets open in multi-select mode.
        expect(screen.getByRole('checkbox', { name: 'Select more than one' })).toBeChecked()
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Automatic/ }))

        await waitFor(() => expect(setSessionAppTargets).toHaveBeenCalledWith('session-1', []))
        await waitFor(() => expect(button).toHaveAccessibleName('Desktop app: Automatic'))
    })

    it('keeps showing a target whose window went offline and never sends it back', async () => {
        getSessionAppTargets.mockResolvedValue(targets(['ep-gone'], [podium]))
        renderSelector()

        const button = await screen.findByTestId('app-target-selector')
        expect(button).toHaveAccessibleName('Desktop app: Offline')

        fireEvent.click(button)
        expect(screen.getByText('1 selected window(s) are no longer connected.')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Rhino · podium\.3dm/ }))

        await waitFor(() => expect(setSessionAppTargets).toHaveBeenCalledWith('session-1', ['ep-podium']))
    })

    it('reports a failed change and reloads the live list', async () => {
        getSessionAppTargets.mockResolvedValue(targets([]))
        setSessionAppTargets.mockRejectedValue(new Error('HTTP 404'))
        renderSelector()

        fireEvent.click(await screen.findByTestId('app-target-selector'))
        fireEvent.click(screen.getByRole('checkbox', { name: 'Select more than one' }))
        fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Rhino · tower\.3dm/ }))

        expect(await screen.findByRole('alert')).toHaveTextContent('Could not change the target. Try again.')
        await waitFor(() => expect(getSessionAppTargets.mock.calls.length).toBeGreaterThan(1))
    })
})
