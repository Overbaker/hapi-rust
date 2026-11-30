import { APP_BRIDGE_APP_LABELS, type AppBridgeEndpointSummary } from '@hapi/protocol/appBridge'

/** "Rhino · tower.3dm", or the app name with the no-document label. */
export function formatAppEndpointLabel(
    endpoint: Pick<AppBridgeEndpointSummary, 'app' | 'document'>,
    noDocumentLabel: string
): string {
    const name = endpoint.document?.name.trim()
    return `${APP_BRIDGE_APP_LABELS[endpoint.app]} · ${name || noDocumentLabel}`
}

/**
 * Next target list after the user picks an endpoint.
 *
 * Single-select replaces the selection (picking the only selected endpoint
 * again clears it, back to automatic); multi-select toggles membership and
 * keeps the order in which endpoints were added.
 */
export function nextAppTargetSelection(current: readonly string[], endpointId: string, multi: boolean): string[] {
    if (multi) {
        return current.includes(endpointId)
            ? current.filter((id) => id !== endpointId)
            : [...current, endpointId]
    }
    return current.length === 1 && current[0] === endpointId ? [] : [endpointId]
}

export type AppTargetSummary =
    | { kind: 'automatic' }
    | { kind: 'selected'; primary: AppBridgeEndpointSummary; extraCount: number }
    /** Every selected window has gone away; the hub will not fall back to another one. */
    | { kind: 'offline'; count: number }

export function summarizeAppTargets(
    endpointIds: readonly string[],
    endpoints: readonly AppBridgeEndpointSummary[]
): AppTargetSummary {
    if (endpointIds.length === 0) return { kind: 'automatic' }
    const primary = endpointIds
        .map((id) => endpoints.find((endpoint) => endpoint.id === id))
        .find((endpoint): endpoint is AppBridgeEndpointSummary => endpoint !== undefined)
    if (!primary) return { kind: 'offline', count: endpointIds.length }
    return { kind: 'selected', primary, extraCount: endpointIds.length - 1 }
}

/** Users who never connected an app and never picked a target see no control. */
export function shouldShowAppTargetSelector(
    data: { endpointIds: readonly string[]; endpoints: readonly unknown[] } | null | undefined
): boolean {
    return Boolean(data && (data.endpoints.length > 0 || data.endpointIds.length > 0))
}
