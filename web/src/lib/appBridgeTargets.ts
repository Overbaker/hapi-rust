import { APP_BRIDGE_APP_LABELS, type AppBridgeEndpointSummary } from '@hapi/protocol/appBridge'

/**
 * What an endpoint is working on: the open document, or for a third-party MCP
 * server its reported name (falling back to the configured server id).
 */
export function getAppEndpointSubject(
    endpoint: Pick<AppBridgeEndpointSummary, 'app' | 'document' | 'mcpServer'>
): string | null {
    if (endpoint.app === 'mcp') {
        return endpoint.mcpServer?.name.trim() || endpoint.mcpServer?.id || null
    }
    return endpoint.document?.name.trim() || null
}

/** "Rhino · tower.3dm", "MCP · RhinoMCP", or the app name with the no-document label. */
export function formatAppEndpointLabel(
    endpoint: Pick<AppBridgeEndpointSummary, 'app' | 'document' | 'mcpServer'>,
    noDocumentLabel: string
): string {
    const app = APP_BRIDGE_APP_LABELS[endpoint.app] ?? endpoint.app
    const subject = getAppEndpointSubject(endpoint)
    if (subject) return `${app} · ${subject}`
    // An mcp endpoint has no document by design; the app name alone is clearer.
    return endpoint.app === 'mcp' ? app : `${app} · ${noDocumentLabel}`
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

/**
 * Users who never connected an app and never picked a target see no control.
 * A response without both arrays (an older hub, a proxy error page) hides the
 * control instead of throwing inside the session header.
 */
export function shouldShowAppTargetSelector(
    data: { endpointIds: readonly string[]; endpoints: readonly unknown[] } | null | undefined
): boolean {
    if (!data || !Array.isArray(data.endpointIds) || !Array.isArray(data.endpoints)) return false
    return data.endpoints.length > 0 || data.endpointIds.length > 0
}
