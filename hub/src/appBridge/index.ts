import { join } from 'node:path'
import { AppBridgeService } from './service'
import { AppBridgeStore } from './store'
import { parseCatalogKeys } from './catalog'

export { AppBridgeService, BridgeRegistrationError, mcpToolFingerprint } from './service'
export { parseCatalogKeys } from './catalog'
export type { BridgeCaller, BridgeTransport } from './service'
export { AppBridgeStore } from './store'

let instance: AppBridgeService | null = null

/** Created once at hub start; routes and the `/bridge` socket namespace share it. */
export function initAppBridge(dataDir: string): AppBridgeService {
    instance = new AppBridgeService(new AppBridgeStore(join(dataDir, 'app-bridge.sqlite')), {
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
