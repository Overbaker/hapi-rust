/**
 * API URL initialization module
 *
 * Handles HAPI_API_URL initialization with priority:
 * 1. Environment variable (highest - allows temporary override)
 * 2. Settings file (~/.hapi/settings.json)
 * 3. Default value (http://localhost:3006)
 */

import { configuration } from '@/configuration'
import { readSettings } from '@/persistence'
import { ensureHubProxyBypass } from '@/utils/proxyEnv'

/** Where the active hub URL came from after initializeApiUrl(). */
export type ApiUrlSource = 'env' | 'settings' | 'default'

/**
 * Initialize API URL
 * Must be called before any API operations
 */
export async function initializeApiUrl(): Promise<ApiUrlSource> {
    let source: ApiUrlSource = 'default'

    // 1. Environment variable has highest priority (allows temporary override)
    if (process.env.HAPI_API_URL) {
        source = 'env'
    } else {
        // 2. Read from settings file (new name first, then legacy)
        const settings = await readSettings()
        if (settings.apiUrl) {
            configuration._setApiUrl(settings.apiUrl)
            source = 'settings'
        } else if (settings.serverUrl) {
            // Migrate from legacy field name
            configuration._setApiUrl(settings.serverUrl)
            source = 'settings'
        }
    }

    ensureHubProxyBypass(configuration.apiUrl)
    return source
}
