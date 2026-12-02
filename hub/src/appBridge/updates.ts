import { readFileSync, statSync } from 'node:fs'
import type { KeyObject } from 'node:crypto'
import {
    AppBridgeSignedUpdatesSchema,
    AppBridgeUpdatesPayloadSchema,
    type AppBridgeSignedUpdates,
    type AppBridgeUpdatesPayload
} from '@hapi/protocol/appBridge'
import { verifySignedText } from './catalog'

export type UpdateManifest = { signed: AppBridgeSignedUpdates; payload: AppBridgeUpdatesPayload }

/**
 * The plug-in update manifest, read from a file the release process drops into the hub's data
 * directory. Re-read when the file changes, so publishing an update needs no hub restart.
 * Only a manifest whose signature verifies is used; a bad file keeps the previous good one.
 */
export class UpdateManifestSource {
    private current: UpdateManifest | null = null
    private stamp = ''
    private lastError: string | null = null

    constructor(private readonly path: string, private readonly keys: Map<string, KeyObject>) {}

    /** Re-reads the file if it changed. Returns true when the manifest in use changed. */
    refresh(): boolean {
        let stamp: string
        try {
            const stat = statSync(this.path)
            stamp = `${stat.mtimeMs}:${stat.size}`
        } catch {
            // No file: no updates are advertised.
            const changed = this.current !== null
            this.current = null
            this.stamp = ''
            this.lastError = null
            return changed
        }
        if (stamp === this.stamp) return false
        this.stamp = stamp
        const next = this.load()
        if (!next) return false
        const changed = next.signed.signature !== this.current?.signed.signature
        this.current = next
        return changed
    }

    get(): UpdateManifest | null {
        return this.current
    }

    error(): string | null {
        return this.lastError
    }

    private load(): UpdateManifest | null {
        try {
            const envelope = AppBridgeSignedUpdatesSchema.safeParse(JSON.parse(readFileSync(this.path, 'utf8')))
            if (!envelope.success) return this.fail('not a signed update manifest')
            const verified = verifySignedText(this.keys, envelope.data)
            if (!verified.ok) return this.fail(verified.reason)
            const payload = AppBridgeUpdatesPayloadSchema.safeParse(JSON.parse(verified.text))
            if (!payload.success) return this.fail('payload does not match the update format')
            this.lastError = null
            return { signed: envelope.data, payload: payload.data }
        } catch (error) {
            return this.fail(error instanceof Error ? error.message : String(error))
        }
    }

    private fail(reason: string): null {
        this.lastError = reason
        console.warn(`[Hub] AIR Bridge update manifest ignored: ${reason}`)
        return null
    }
}
