import { join } from 'node:path'
import { AppBridgeService } from './service'
import { AppBridgeStore } from './store'
import { parseCatalogKeys } from './catalog'
import { PortalReviewerSync } from './reviewers'

export { AppBridgeService, BridgeRegistrationError, mcpToolFingerprint } from './service'
export { parseCatalogKeys } from './catalog'
export { PortalReviewerSync, portalSyncSignature } from './reviewers'
export type { BridgeCaller, BridgeTransport } from './service'
export { AppBridgeStore } from './store'

let instance: AppBridgeService | null = null

/** Created once at hub start; routes and the `/bridge` socket namespace share it. */
export type AppBridgeHubIdentity = {
    /** The hub's base CLI token (signs Portal sync requests). */
    cliApiToken: string
    /** The hub's public URL (fallback identity in the Portal). */
    publicUrl: string
}

/**
 * Reviewers can come from AIRPortal: set HAPI_APP_BRIDGE_REVIEWERS_URL to the Portal's
 * hub-sync endpoint, and HAPI_APP_BRIDGE_PORTAL_HUB_URL when the URL registered in the
 * Portal differs from HAPI_PUBLIC_URL.
 */
function createPortalReviewerSync(store: AppBridgeStore, hub: AppBridgeHubIdentity | undefined): PortalReviewerSync | undefined {
    const url = process.env.HAPI_APP_BRIDGE_REVIEWERS_URL?.trim()
    if (!url || !hub?.cliApiToken) return undefined
    const hubUrl = (process.env.HAPI_APP_BRIDGE_PORTAL_HUB_URL?.trim() || hub.publicUrl).replace(/\/+$/, '')
    const sync = new PortalReviewerSync({ url, hubUrl, token: hub.cliApiToken, store })
    sync.start()
    console.log(`[Hub] AIR Bridge reviewers: syncing from ${url} as ${hubUrl}`)
    return sync
}

export function initAppBridge(dataDir: string, hub?: AppBridgeHubIdentity): AppBridgeService {
    const store = new AppBridgeStore(join(dataDir, 'app-bridge.sqlite'))
    instance = new AppBridgeService(store, {
        portalReviewers: createPortalReviewerSync(store, hub),
        // Comma-separated namespaces that may approve third-party MCP tools.
        mcpReviewers: (process.env.HAPI_APP_BRIDGE_ADMINS ?? '').split(','),
        // keyId:base64(raw Ed25519 public key), comma-separated. Plugins whose catalog does not verify are refused.
        catalogKeys: parseCatalogKeys(process.env.HAPI_APP_BRIDGE_CATALOG_KEYS)
    })
    return instance
}

export function getAppBridge(): AppBridgeService | null {
    return instance
}

/** Tests only. */
export function setAppBridgeForTests(service: AppBridgeService | null): void {
    instance = service
}
