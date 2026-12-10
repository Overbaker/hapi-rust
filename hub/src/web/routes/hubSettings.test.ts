import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { STOCK_PEER_SPAWN_DEFAULTS } from '@hapi/protocol/peerSpawnDefaults'
import type { WebAppEnv } from '../middleware/auth'
import { createHubSettingsRoutes } from './hubSettings'
import { writeAutoBridgeTransientModelErrorsEnabled } from '../../config/autoBridgeTransientModelErrors'
import { writeSessionSummaryContractEnabled } from '../../config/sessionSummaryContract'
import { writeSessionSummaryInChatEnabled } from '../../config/sessionSummaryInChat'
import { isNameOnceTitlePolicyEnabled, setNameOnceTitlePolicyEnabled } from '../../store/sessionTitleLock'

const directories: string[] = []
const stockPeerSpawnDefaults = {
    ...STOCK_PEER_SPAWN_DEFAULTS,
    permissionMode: 'bypassPermissions' as const
}

afterEach(async () => {
    setNameOnceTitlePolicyEnabled(false)
    await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('GET/PUT /api/hub-settings', () => {
    async function createApp(namespace = 'default') {
        const dataDir = await mkdtemp(join(tmpdir(), 'hapi-hub-settings-'))
        directories.push(dataDir)
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', namespace)
            await next()
        })
        app.route('/api', createHubSettingsRoutes(dataDir))
        return { app, dataDir }
    }

    it('returns default off for emit, chat display, auto-bridge, and stock peer spawn defaults', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings')
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(await response.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            shareOwnerSettingsWithNamespaces: false,
            canUseOwnerSettings: true,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists emit toggle for owner without changing display or auto-bridge', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryContract: true })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            shareOwnerSettingsWithNamespaces: false,
            canUseOwnerSettings: true,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })

        const get = await app.request('/api/hub-settings')
        expect(await get.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            shareOwnerSettingsWithNamespaces: false,
            canUseOwnerSettings: true,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists chat display toggle for owner without changing emit', async () => {
        const { app, dataDir } = await createApp()
        await writeSessionSummaryContractEnabled(dataDir, 'default', true)

        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryInChat: true })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: true,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            shareOwnerSettingsWithNamespaces: false,
            canUseOwnerSettings: true,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists autoBridgeTransientModelErrors toggle for owner', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ autoBridgeTransientModelErrors: true })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: true,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            shareOwnerSettingsWithNamespaces: false,
            canUseOwnerSettings: true,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists the follow-up default for owner', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ followUpDefault: 'queue' })
        })
        expect(put.status).toBe(200)
        expect(((await (await app.request('/api/hub-settings')).json()) as { followUpDefault?: string }).followUpDefault).toBe('queue')
    })

    it('persists agentTitlePolicy name_once for owner', async () => {
        const { app } = await createApp()
        expect(isNameOnceTitlePolicyEnabled()).toBe(false)
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agentTitlePolicy: 'name_once' })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'name_once',
            shareOwnerSettingsWithNamespaces: false,
            canUseOwnerSettings: true,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
        // Runtime flag applies only after a successful settings commit (#2831).
        expect(isNameOnceTitlePolicyEnabled()).toBe(true)
        const get = await app.request('/api/hub-settings')
        expect(await get.json()).toMatchObject({ agentTitlePolicy: 'name_once' })
    })

    it('persists peer spawn defaults', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: {
                    agent: 'cursor',
                    permissionMode: 'yolo',
                    models: { cursor: 'auto' }
                }
            })
        })
        expect(put.status).toBe(200)
        expect(await put.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            shareOwnerSettingsWithNamespaces: false,
            canUseOwnerSettings: true,
            peerSpawnDefaults: {
                agent: 'cursor',
                permissionMode: 'yolo',
                models: {
                    claude: 'sonnet',
                    cursor: 'auto'
                }
            }
        })
    })

    it('clears a saved peer spawn model override with an empty string', async () => {
        const { app } = await createApp()
        await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: {
                    agent: 'codex',
                    permissionMode: 'default',
                    models: { codex: 'gpt-5' }
                }
            })
        })

        const clear = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: {
                    agent: 'codex',
                    permissionMode: 'default',
                    models: { codex: '' }
                }
            })
        })
        expect(clear.status).toBe(200)
        expect(await clear.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            shareOwnerSettingsWithNamespaces: false,
            canUseOwnerSettings: true,
            peerSpawnDefaults: {
                agent: 'codex',
                permissionMode: 'default',
                models: {
                    claude: 'sonnet'
                }
            }
        })
    })

    it('rejects invalid body', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryContract: 'yes' })
        })
        expect(response.status).toBe(400)
    })

    it('rejects combined two-field updates', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                sessionSummaryContract: true,
                autoBridgeTransientModelErrors: true
            })
        })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({ error: 'Update one hub setting per request' })
    })

    it('rejects retired gemini as peer spawn default agent', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                peerSpawnDefaults: { agent: 'gemini' }
            })
        })
        expect(response.status).toBe(400)
    })

    it('rejects empty body', async () => {
        const { app } = await createApp()
        const response = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({})
        })
        expect(response.status).toBe(400)
    })

    it('gives every namespace its own settings', async () => {
        const { app: ownerApp, dataDir } = await createApp('default')
        await writeSessionSummaryInChatEnabled(dataDir, 'default', true)

        const tenantApp = new Hono<WebAppEnv>()
        tenantApp.use('*', async (c, next) => {
            c.set('namespace', 'tenant')
            await next()
        })
        tenantApp.route('/api', createHubSettingsRoutes(dataDir))

        // The owner's choice does not show up for the tenant.
        const get = await tenantApp.request('/api/hub-settings')
        expect(get.status).toBe(200)
        expect(await get.json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            shareOwnerSettingsWithNamespaces: false,
            canUseOwnerSettings: false,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })

        const put = await tenantApp.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionSummaryContract: true })
        })
        expect(put.status).toBe(200)
        const peers = await tenantApp.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ peerSpawnDefaults: { agent: 'codex', models: { codex: 'gpt-x' } } })
        })
        expect(peers.status).toBe(200)

        const tenantAfter = await (await tenantApp.request('/api/hub-settings')).json() as {
            sessionSummaryContract: boolean
            sessionSummaryInChat: boolean
            peerSpawnDefaults: { agent: string; models: Record<string, string> }
        }
        expect(tenantAfter.sessionSummaryContract).toBe(true)
        expect(tenantAfter.sessionSummaryInChat).toBe(false)
        expect(tenantAfter.peerSpawnDefaults.agent).toBe('codex')
        expect(tenantAfter.peerSpawnDefaults.models.codex).toBe('gpt-x')

        // ...and the tenant's writes do not reach the owner.
        expect(await (await ownerApp.request('/api/hub-settings')).json()).toEqual({
            sessionSummaryContract: false,
            sessionSummaryInChat: true,
            autoBridgeTransientModelErrors: false,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            shareOwnerSettingsWithNamespaces: false,
            canUseOwnerSettings: true,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('keeps the hub-wide follow-up default and title policy owner-only', async () => {
        const { dataDir } = await createApp('default')
        const tenantApp = new Hono<WebAppEnv>()
        tenantApp.use('*', async (c, next) => {
            c.set('namespace', 'tenant')
            await next()
        })
        tenantApp.route('/api', createHubSettingsRoutes(dataDir))
        for (const body of [{ followUpDefault: 'queue' }, { agentTitlePolicy: 'name_once' }]) {
            const put = await tenantApp.request('/api/hub-settings', {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body)
            })
            expect(put.status).toBe(403)
        }
    })

    it('lets only the owner turn sharing of owner settings on and off', async () => {
        const { app: ownerApp, dataDir } = await createApp('default')
        const tenantApp = new Hono<WebAppEnv>()
        tenantApp.use('*', async (c, next) => {
            c.set('namespace', 'tenant')
            await next()
        })
        tenantApp.route('/api', createHubSettingsRoutes(dataDir))
        const put = (app: Hono<WebAppEnv>, value: boolean) => app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ shareOwnerSettingsWithNamespaces: value })
        })

        expect((await tenantApp.request('/api/hub-settings')).ok).toBe(true)
        expect((await put(tenantApp, true)).status).toBe(403)
        expect((await put(ownerApp, true)).status).toBe(200)
        const shared = await (await tenantApp.request('/api/hub-settings')).json() as { canUseOwnerSettings: boolean }
        expect(shared.canUseOwnerSettings).toBe(true)
        expect((await put(tenantApp, false)).status).toBe(403)
        expect((await put(ownerApp, false)).status).toBe(200)
        const tenant = await (await tenantApp.request('/api/hub-settings')).json() as {
            shareOwnerSettingsWithNamespaces: boolean
            canUseOwnerSettings: boolean
        }
        expect(tenant.shareOwnerSettingsWithNamespaces).toBe(false)
        expect(tenant.canUseOwnerSettings).toBe(false)
        const owner = await (await ownerApp.request('/api/hub-settings')).json() as { canUseOwnerSettings: boolean }
        expect(owner.canUseOwnerSettings).toBe(true)
    })

    it('survives a prior write via settings helpers', async () => {
        const { app, dataDir } = await createApp()
        await writeSessionSummaryContractEnabled(dataDir, 'default', true)
        await writeSessionSummaryInChatEnabled(dataDir, 'default', true)
        await writeAutoBridgeTransientModelErrorsEnabled(dataDir, 'default', true)
        const response = await app.request('/api/hub-settings')
        expect(await response.json()).toEqual({
            sessionSummaryContract: true,
            sessionSummaryInChat: true,
            autoBridgeTransientModelErrors: true,
            translateInputByDefault: false,
            followUpDefault: 'steer',
            agentTitlePolicy: 'allow_rename',
            shareOwnerSettingsWithNamespaces: false,
            canUseOwnerSettings: true,
            peerSpawnDefaults: stockPeerSpawnDefaults
        })
    })

    it('persists the translation default for the owner', async () => {
        const { app } = await createApp()
        const put = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ translateInputByDefault: true })
        })
        expect(put.status).toBe(200)
        expect(((await put.json()) as { translateInputByDefault: boolean }).translateInputByDefault).toBe(true)
        const get = await app.request('/api/hub-settings')
        expect(((await get.json()) as { translateInputByDefault: boolean }).translateInputByDefault).toBe(true)
    })

    it('refuses to turn the translation default on without a provider', async () => {
        const dataDir = await mkdtemp(join(tmpdir(), 'hapi-hub-settings-'))
        directories.push(dataDir)
        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        const engine = { isInputTranslationAvailable: () => false }
        app.route('/api', createHubSettingsRoutes(dataDir, () => engine as never))
        const on = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ translateInputByDefault: true })
        })
        expect(on.status).toBe(400)
        const off = await app.request('/api/hub-settings', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ translateInputByDefault: false })
        })
        expect(off.status).toBe(200)
    })
})
