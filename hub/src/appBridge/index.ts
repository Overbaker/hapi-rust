import { join } from 'node:path'
import { AppBridgeService } from './service'
import { AppBridgeStore } from './store'

export { AppBridgeService } from './service'
export type { BridgeCaller, BridgeTransport } from './service'
export { AppBridgeStore } from './store'

let instance: AppBridgeService | null = null

/** Created once at hub start; routes and the `/bridge` socket namespace share it. */
export function initAppBridge(dataDir: string): AppBridgeService {
    instance = new AppBridgeService(new AppBridgeStore(join(dataDir, 'app-bridge.sqlite')))
    return instance
}

export function getAppBridge(): AppBridgeService | null {
    return instance
}

/** Tests only. */
export function setAppBridgeForTests(service: AppBridgeService | null): void {
    instance = service
}
