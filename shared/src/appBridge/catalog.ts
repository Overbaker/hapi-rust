import type { AppBridgeApp, AppBridgeCatalogTool } from './protocol'

/**
 * First-party tool catalogs (Rhino, Revit) are no longer compiled into the hub: each
 * plugin build ships a catalog signed in the AIR Bridge repository, and the hub verifies
 * it (see AppBridgeSignedCatalogSchema). Third-party MCP tools need per-version approval.
 */
export type AppBridgeToolTier = AppBridgeCatalogTool['tier']

export type AppBridgeToolDefinition = {
    name: string
    title: string
    description: string
    tier: AppBridgeToolTier
    /** The plugin asks the user in the app before every execution. */
    confirmInApp?: boolean
    inputSchema: Record<string, unknown>
}

/** Whether write tools are on for a namespace that never changed the setting. */
export const APP_BRIDGE_DEFAULT_WRITE_ENABLED: Record<AppBridgeApp, boolean> = {
    rhino: true,
    revit: false,
    // Each third-party tool is already approved with a tier by a hub admin.
    mcp: true
}

/**
 * Script tools run agent-written code. On by default (a namespace can turn them off);
 * every run is still shown in the app and must be confirmed there.
 */
export const APP_BRIDGE_DEFAULT_SCRIPT_ENABLED: Record<AppBridgeApp, boolean> = {
    rhino: true,
    revit: true,
    mcp: true
}

export const APP_BRIDGE_APP_LABELS: Record<AppBridgeApp, string> = {
    rhino: 'Rhino',
    revit: 'Revit',
    mcp: 'MCP'
}
