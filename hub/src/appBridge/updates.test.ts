import { afterEach, describe, expect, it } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APP_BRIDGE_CATALOG_FORMAT, APP_BRIDGE_UPDATES_FORMAT, compareAppBridgeVersions } from '@hapi/protocol/appBridge'
import { parseCatalogKeys } from './catalog'
import { AppBridgeService, BridgeRegistrationError } from './service'
import { AppBridgeStore } from './store'
import { UpdateManifestSource } from './updates'

const keys = generateKeyPairSync('ed25519')
const raw = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64')
const catalogKeys = () => parseCatalogKeys(`k1:${raw}`)
const signText = (payload: string, privateKey = keys.privateKey) => ({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64'), keyId: 'k1' })

const entry = (latest: string, minimum: string) => ({
    latest, minimum, notes: 'fixes',
    package: { file: `air-bridge-${latest}-rh8_0-win.yak`, sha256: 'a'.repeat(64), size: 1000 }
})
const manifest = (apps: Record<string, unknown>, source = '\\\\files\\AIRBridge') =>
    JSON.stringify(signText(JSON.stringify({ format: APP_BRIDGE_UPDATES_FORMAT, issuedAt: 1, source, apps })))

let dir = ''
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = '' })
function file(content: string, bump = 0) {
    dir ||= mkdtempSync(join(tmpdir(), 'air-updates-'))
    const path = join(dir, 'app-bridge-updates.json')
    writeFileSync(path, content)
    const t = new Date(Date.now() + bump * 1000)
    utimesSync(path, t, t)
    return path
}

describe('update manifest source', () => {
    it('uses only a manifest whose signature verifies, and keeps the last good one', () => {
        const path = file(manifest({ rhino: entry('0.4.1', '0.4.0') }))
        const source = new UpdateManifestSource(path, catalogKeys())
        expect(source.refresh()).toBe(true)
        expect(source.get()?.payload.apps.rhino?.latest).toBe('0.4.1')

        // Tampered text (e.g. a different source folder) is ignored.
        const good = JSON.parse(manifest({ rhino: entry('0.4.2', '0.4.0') }))
        good.payload = good.payload.replace('\\\\\\\\files', '\\\\\\\\evil')
        file(JSON.stringify(good), 5)
        expect(source.refresh()).toBe(false)
        expect(source.get()?.payload.apps.rhino?.latest).toBe('0.4.1')
        expect(source.error()).toContain('signature')

        // Signed by another key: ignored too.
        const other = generateKeyPairSync('ed25519').privateKey
        file(JSON.stringify(signText(JSON.stringify({ format: APP_BRIDGE_UPDATES_FORMAT, issuedAt: 2, source: 'x:\\y', apps: {} }), other)), 10)
        expect(source.refresh()).toBe(false)

        // A valid new manifest replaces it.
        file(manifest({ rhino: entry('0.4.3', '0.4.1') }), 15)
        expect(source.refresh()).toBe(true)
        expect(source.get()?.payload.apps.rhino?.minimum).toBe('0.4.1')
    })

    it('no file means no updates', () => {
        const source = new UpdateManifestSource('/nonexistent/air-updates.json', catalogKeys())
        expect(source.refresh()).toBe(false)
        expect(source.get()).toBeNull()
    })
})

describe('minimum version on registration', () => {
    function setup(apps: Record<string, unknown>) {
        const service = new AppBridgeService(new AppBridgeStore(':memory:'), {
            catalogKeys: catalogKeys(),
            updates: new UpdateManifestSource(file(manifest(apps)), catalogKeys())
        })
        const { token } = service.store.createToken('alice', 'desk')
        return { service, stored: service.authenticate(token)! }
    }
    const catalog = signText(JSON.stringify({ format: APP_BRIDGE_CATALOG_FORMAT, app: 'rhino', catalogVersion: '0.4.0', guidance: '', tools: [] }))
    const transport = { request: async () => ({ ok: true }), disconnect() {} }
    const reg = (pluginVersion: string, app: 'rhino' | 'mcp' = 'rhino') => ({
        app, appVersion: '8', pluginVersion, instanceId: 'inst-00000001', machineName: 'D', document: null, tools: [], paused: false,
        ...(app === 'mcp' ? { mcpServer: { id: 'x', name: 'x', version: '1' }, mcpTools: [] } : { catalog })
    })

    it('refuses builds below the minimum with update_required, accepts others, and hands out the signed manifest', () => {
        const { service, stored } = setup({ rhino: entry('0.4.1', '0.4.0'), 'mcp-proxy': entry('0.5.0', '0.5.0') })
        try {
            service.register(stored, transport, reg('0.3.1'))
            throw new Error('expected refusal')
        } catch (error) {
            expect(error).toBeInstanceOf(BridgeRegistrationError)
            expect((error as BridgeRegistrationError).code).toBe('update_required')
        }
        expect(service.register(stored, transport, reg('0.4.0'))).toBeTruthy()
        // The proxy registers as app "mcp" and is checked against the mcp-proxy entry.
        expect(() => service.register(stored, transport, reg('0.4.0', 'mcp'))).toThrow(BridgeRegistrationError)
        expect(JSON.parse(service.signedUpdates()!.payload).apps.rhino.latest).toBe('0.4.1')
    })

    it('without a manifest nothing is refused', () => {
        const service = new AppBridgeService(new AppBridgeStore(':memory:'), { catalogKeys: catalogKeys() })
        const { token } = service.store.createToken('alice', 'desk')
        expect(service.register(service.authenticate(token)!, transport, reg('0.0.1'))).toBeTruthy()
        expect(service.signedUpdates()).toBeUndefined()
    })
})

describe('compareAppBridgeVersions', () => {
    it('orders dotted numeric versions', () => {
        expect(compareAppBridgeVersions('0.4.0', '0.4.0')).toBe(0)
        expect(compareAppBridgeVersions('0.4', '0.4.0')).toBe(0)
        expect(compareAppBridgeVersions('0.3.10', '0.4.0')).toBe(-1)
        expect(compareAppBridgeVersions('0.10.0', '0.9.9')).toBe(1)
        expect(compareAppBridgeVersions('1.0.0.1', '1.0.0')).toBe(1)
    })
})
