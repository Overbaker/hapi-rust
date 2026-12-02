import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto'
import {
    AppBridgeCatalogPayloadSchema,
    type AppBridgeApp,
    type AppBridgeCatalogPayload,
    type AppBridgeSignedCatalog
} from '@hapi/protocol/appBridge'

/** DER prefix that turns a raw 32-byte Ed25519 public key into SPKI. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/**
 * Parse `keyId:base64RawPublicKey[,keyId:...]` (HAPI_APP_BRIDGE_CATALOG_KEYS).
 * Several keys allow rotating the signing key without breaking installed plugins.
 */
export function parseCatalogKeys(raw: string | undefined): Map<string, KeyObject> {
    const keys = new Map<string, KeyObject>()
    for (const entry of (raw ?? '').split(',').map((part) => part.trim()).filter(Boolean)) {
        const separator = entry.indexOf(':')
        if (separator <= 0) throw new Error(`Invalid catalog key entry "${entry}": expected keyId:base64`)
        const keyId = entry.slice(0, separator)
        const bytes = Buffer.from(entry.slice(separator + 1), 'base64')
        if (bytes.length !== 32) throw new Error(`Catalog key "${keyId}" must be a raw 32-byte Ed25519 public key`)
        keys.set(keyId, createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: 'der', type: 'spki' }))
    }
    return keys
}

/** Verifies an Ed25519-signed envelope and returns the signed text, or why it was refused. */
export function verifySignedText(keys: Map<string, KeyObject>, signed: { payload: string; signature: string; keyId: string }): { ok: true; text: string } | { ok: false; reason: string } {
    const key = keys.get(signed.keyId)
    if (!key) return { ok: false, reason: `unknown signing key "${signed.keyId}"` }
    let valid = false
    try {
        valid = verify(null, Buffer.from(signed.payload, 'utf8'), key, Buffer.from(signed.signature, 'base64'))
    } catch {
        valid = false
    }
    return valid ? { ok: true, text: signed.payload } : { ok: false, reason: 'signature does not verify' }
}

export type CatalogCheck =
    | { ok: true; catalog: AppBridgeCatalogPayload }
    | { ok: false; reason: string }

/**
 * Verifies plugin-shipped catalogs. A workstation cannot change a tool's name, text or
 * tier without the signing key, which lives only in the AIR Bridge release pipeline.
 */
export class CatalogVerifier {
    private readonly cache = new Map<string, CatalogCheck>()

    constructor(private readonly keys: Map<string, KeyObject>) {}

    check(app: AppBridgeApp, signed: AppBridgeSignedCatalog): CatalogCheck {
        const cacheKey = createHash('sha256').update(`${signed.keyId}\n${signed.signature}\n${signed.payload}`).digest('hex')
        let result = this.cache.get(cacheKey)
        if (!result) {
            result = this.verify(signed)
            if (this.cache.size > 200) this.cache.clear()
            this.cache.set(cacheKey, result)
        }
        if (result.ok && result.catalog.app !== app) {
            return { ok: false, reason: `catalog is for ${result.catalog.app}, not ${app}` }
        }
        return result
    }

    private verify(signed: AppBridgeSignedCatalog): CatalogCheck {
        const key = this.keys.get(signed.keyId)
        if (!key) return { ok: false, reason: `unknown catalog signing key "${signed.keyId}"` }
        let valid = false
        try {
            valid = verify(null, Buffer.from(signed.payload, 'utf8'), key, Buffer.from(signed.signature, 'base64'))
        } catch {
            valid = false
        }
        if (!valid) return { ok: false, reason: 'catalog signature does not verify' }
        let json: unknown
        try {
            json = JSON.parse(signed.payload)
        } catch {
            return { ok: false, reason: 'catalog payload is not JSON' }
        }
        const parsed = AppBridgeCatalogPayloadSchema.safeParse(json)
        if (!parsed.success) return { ok: false, reason: 'catalog payload does not match the expected format' }
        const names = new Set<string>()
        for (const tool of parsed.data.tools) {
            if (names.has(tool.name)) return { ok: false, reason: `catalog lists tool "${tool.name}" twice` }
            names.add(tool.name)
        }
        return { ok: true, catalog: parsed.data }
    }
}
