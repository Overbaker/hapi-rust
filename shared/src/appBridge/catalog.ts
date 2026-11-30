import type { AppBridgeApp } from './protocol'
import { RHINO_TOOLS } from './catalog.rhino'
import { REVIT_TOOLS } from './catalog.revit'

/**
 * First-party tool catalog. The hub owns names, descriptions, schemas and
 * tiers; a plugin only reports which names it implements. Agents therefore
 * never read tool text supplied by a workstation.
 */
export type AppBridgeToolTier = 'read' | 'write'

export type AppBridgeToolDefinition = {
    name: string
    title: string
    description: string
    tier: AppBridgeToolTier
    /** The plugin asks the user in the app before every execution. */
    confirmInApp?: boolean
    inputSchema: Record<string, unknown>
}

const CATALOG: Record<AppBridgeApp, readonly AppBridgeToolDefinition[]> = {
    rhino: RHINO_TOOLS,
    revit: REVIT_TOOLS
}

/** Whether write tools are on for a namespace that never changed the setting. */
export const APP_BRIDGE_DEFAULT_WRITE_ENABLED: Record<AppBridgeApp, boolean> = {
    rhino: true,
    revit: false
}

export const APP_BRIDGE_APP_LABELS: Record<AppBridgeApp, string> = {
    rhino: 'Rhino',
    revit: 'Revit'
}

export function getAppBridgeCatalog(app: AppBridgeApp): readonly AppBridgeToolDefinition[] {
    return CATALOG[app]
}

export function findAppBridgeTool(app: AppBridgeApp, name: string): AppBridgeToolDefinition | undefined {
    return CATALOG[app].find((tool) => tool.name === name)
}
