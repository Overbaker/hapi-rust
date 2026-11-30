import { describe, expect, it } from 'bun:test'
import type { AppBridgeCallRequest, AppBridgeEndpointRegister } from '@hapi/protocol/appBridge'
import { AppBridgeService, type BridgeCaller, type BridgeTransport } from './service'
import { AppBridgeStore } from './store'

function createService(): AppBridgeService {
    return new AppBridgeService(new AppBridgeStore(':memory:'))
}

type FakeTransport = BridgeTransport & { calls: AppBridgeCallRequest[]; disconnected: boolean }

function fakeTransport(handler?: (request: AppBridgeCallRequest) => Promise<unknown> | unknown): FakeTransport {
    const transport: FakeTransport = {
        calls: [],
        disconnected: false,
        async request(payload) {
            transport.calls.push(payload)
            return handler ? await handler(payload) : { ok: true, content: [{ type: 'text', text: 'done' }] }
        },
        disconnect() {
            transport.disconnected = true
        }
    }
    return transport
}

function registration(overrides: Partial<AppBridgeEndpointRegister> = {}): AppBridgeEndpointRegister {
    return {
        app: 'rhino',
        appVersion: '8.0',
        pluginVersion: '0.1.0',
        instanceId: 'instance-0001',
        machineName: 'DESK-1',
        document: { id: 'doc-1', name: 'tower.3dm' },
        tools: ['get_document_info', 'create_objects', 'not_in_catalog'],
        paused: false,
        ...overrides
    }
}

function connect(service: AppBridgeService, namespace: string, overrides: Partial<AppBridgeEndpointRegister> = {}, handler?: Parameters<typeof fakeTransport>[0]) {
    const { token } = service.store.createToken(namespace, `${namespace} desk`)
    const stored = service.authenticate(token)!
    const transport = fakeTransport(handler)
    const id = service.register(stored, transport, registration(overrides))
    return { id, token, stored, transport }
}

const caller = (namespace: string, sessionId = `${namespace}-session`): BridgeCaller => ({
    namespace,
    sessionId,
    sessionTitle: `${namespace} title`
})

describe('AppBridgeService tenant isolation', () => {
    it('lists only the caller namespace endpoints', () => {
        const service = createService()
        const alice = connect(service, 'alice')
        connect(service, 'bob', { instanceId: 'instance-0002' })

        const listed = service.listForSession(caller('alice')).endpoints
        expect(listed.map((endpoint) => endpoint.id)).toEqual([alice.id])
        expect(service.listEndpoints('carol')).toEqual([])
    })

    it('refuses an explicit endpoint id from another namespace', async () => {
        const service = createService()
        const alice = connect(service, 'alice')
        const bob = connect(service, 'bob', { instanceId: 'instance-0002' })

        const result = await service.call(caller('bob'), { endpoint: alice.id, tool: 'get_document_info' })
        expect(result.ok).toBe(false)
        expect(result.error?.code).toBe('no_endpoint')
        expect(result.candidates?.map((candidate) => candidate.id)).toEqual([bob.id])
        expect(alice.transport.calls).toHaveLength(0)
        expect(service.toolsForSession(caller('bob'), alice.id)).toBeNull()
    })

    it('never routes an implicit call across namespaces', async () => {
        const service = createService()
        const alice = connect(service, 'alice')
        const bob = connect(service, 'bob', { instanceId: 'instance-0002' })

        const result = await service.call(caller('bob'), { tool: 'get_document_info' })
        expect(result.ok).toBe(true)
        expect(result.endpoint?.id).toBe(bob.id)
        expect(alice.transport.calls).toHaveLength(0)
        expect(bob.transport.calls[0]?.sessionTitle).toBe('bob title')
    })

    it('rejects foreign endpoint ids as session targets and ignores foreign target entries', () => {
        const service = createService()
        const alice = connect(service, 'alice')
        connect(service, 'bob', { instanceId: 'instance-0002' })

        expect(service.setTargets('bob', 'shared-session-id', [alice.id])).toBe(false)
        expect(service.setTargets('alice', 'shared-session-id', [alice.id])).toBe(true)
        expect(service.getTargets('bob', 'shared-session-id').endpointIds).toEqual([])
    })

    it('scopes token revocation to the owning namespace and drops its endpoints', () => {
        const service = createService()
        const alice = connect(service, 'alice')

        expect(service.revokeToken('bob', alice.stored.id)).toBe(false)
        expect(service.listEndpoints('alice')).toHaveLength(1)

        expect(service.revokeToken('alice', alice.stored.id)).toBe(true)
        expect(alice.transport.disconnected).toBe(true)
        expect(service.listEndpoints('alice')).toEqual([])
        expect(service.authenticate(alice.token)).toBeNull()
    })
})

describe('AppBridgeService target resolution', () => {
    it('fails with candidates instead of guessing between two windows', async () => {
        const service = createService()
        const first = connect(service, 'alice')
        const second = connect(service, 'alice', { instanceId: 'instance-0002', document: { id: 'doc-2', name: 'podium.3dm' } })

        const ambiguous = await service.call(caller('alice'), { tool: 'get_document_info' })
        expect(ambiguous.error?.code).toBe('ambiguous_endpoint')
        expect(ambiguous.candidates).toHaveLength(2)

        const explicit = await service.call(caller('alice'), { endpoint: second.id, tool: 'get_document_info' })
        expect(explicit.ok).toBe(true)
        // The first explicit choice becomes the session's target.
        const followUp = await service.call(caller('alice'), { tool: 'get_document_info' })
        expect(followUp.endpoint?.id).toBe(second.id)
        expect(first.transport.calls).toHaveLength(0)
    })

    it('requires an explicit endpoint once a session has several targets', async () => {
        const service = createService()
        const first = connect(service, 'alice')
        const second = connect(service, 'alice', { instanceId: 'instance-0002' })
        service.setTargets('alice', 'alice-session', [first.id, second.id])

        const result = await service.call(caller('alice'), { tool: 'get_document_info' })
        expect(result.error?.code).toBe('ambiguous_endpoint')
        expect(first.transport.calls.length + second.transport.calls.length).toBe(0)
    })

    it('does not fall back to another window when the selected one is offline', async () => {
        const service = createService()
        const first = connect(service, 'alice')
        const second = connect(service, 'alice', { instanceId: 'instance-0002' })
        service.setTargets('alice', 'alice-session', [first.id])
        service.unregister(first.id, first.transport)

        const result = await service.call(caller('alice'), { tool: 'get_document_info' })
        expect(result.error?.code).toBe('endpoint_offline')
        expect(second.transport.calls).toHaveLength(0)
    })

    it('reports no endpoint when nothing is connected', async () => {
        const result = await createService().call(caller('alice'), { tool: 'get_document_info' })
        expect(result.error?.code).toBe('no_endpoint')
    })
})

describe('AppBridgeService tool policy', () => {
    it('hides tools outside the hub catalog and refuses to call them', async () => {
        const service = createService()
        const alice = connect(service, 'alice')

        const tools = service.toolsForSession(caller('alice'), alice.id)!.tools.map((tool) => tool.name)
        expect(tools).toEqual(['get_document_info', 'create_objects'])

        const result = await service.call(caller('alice'), { tool: 'not_in_catalog' })
        expect(result.error?.code).toBe('unknown_tool')
        // In the catalog, but this plugin build did not report it.
        expect((await service.call(caller('alice'), { tool: 'list_layers' })).error?.code).toBe('unknown_tool')
        expect(alice.transport.calls).toHaveLength(0)
    })

    it('keeps Revit write tools off until the namespace enables them', async () => {
        const service = createService()
        const alice = connect(service, 'alice', { app: 'revit', tools: ['get_document_info', 'create_walls'] })
        const args = { walls: [] }

        expect((await service.call(caller('alice'), { tool: 'create_walls', arguments: args })).error?.code).toBe('write_disabled')
        expect((await service.call(caller('alice'), { tool: 'get_document_info' })).ok).toBe(true)

        service.setWriteEnabled('alice', 'revit', true)
        expect((await service.call(caller('alice'), { tool: 'create_walls', arguments: args })).ok).toBe(true)
        expect(service.writeEnabled('bob', 'revit')).toBe(false)
        expect(alice.transport.calls.map((call) => call.tool)).toEqual(['get_document_info', 'create_walls'])
    })

    it('refuses calls while the user paused the app', async () => {
        const service = createService()
        const alice = connect(service, 'alice')
        service.update(alice.id, alice.transport, { paused: true })

        expect((await service.call(caller('alice'), { tool: 'get_document_info' })).error?.code).toBe('paused')
        expect(alice.transport.calls).toHaveLength(0)
    })
})

describe('AppBridgeService call execution', () => {
    it('runs calls to one window serially and audits them', async () => {
        const service = createService()
        let active = 0
        let maxActive = 0
        connect(service, 'alice', {}, async () => {
            active += 1
            maxActive = Math.max(maxActive, active)
            await new Promise((resolve) => setTimeout(resolve, 10))
            active -= 1
            return { ok: true }
        })

        await Promise.all([
            service.call(caller('alice', 's1'), { tool: 'get_document_info' }),
            service.call(caller('alice', 's2'), { tool: 'get_document_info' }),
            service.call(caller('alice', 's3'), { tool: 'get_document_info' })
        ])
        expect(maxActive).toBe(1)
        expect(service.store.countCalls('alice')).toBe(3)
        expect(service.store.countCalls('bob')).toBe(0)
    })

    it('maps a transport failure to timeout, or offline when the app dropped', async () => {
        const service = createService()
        const alice = connect(service, 'alice', {}, () => { throw new Error('operation has timed out') })
        expect((await service.call(caller('alice'), { tool: 'get_document_info' })).error?.code).toBe('timeout')

        const dropping = connect(service, 'bob', { instanceId: 'instance-0002' }, () => {
            service.unregister(dropping.id, dropping.transport)
            throw new Error('disconnected')
        })
        expect((await service.call(caller('bob'), { tool: 'get_document_info' })).error?.code).toBe('endpoint_offline')
        expect(alice.transport.calls).toHaveLength(1)
    })

    it('rejects malformed plugin results', async () => {
        const service = createService()
        connect(service, 'alice', {}, () => ({ content: 'nope' }))
        expect((await service.call(caller('alice'), { tool: 'get_document_info' })).error?.code).toBe('internal')
    })

    it('keeps the endpoint id stable across a reconnect and ignores the stale socket', () => {
        const service = createService()
        const alice = connect(service, 'alice')
        const replacement = fakeTransport()
        const sameId = service.register(alice.stored, replacement, registration())

        expect(sameId).toBe(alice.id)
        expect(alice.transport.disconnected).toBe(true)
        service.unregister(alice.id, alice.transport)
        expect(service.listEndpoints('alice')).toHaveLength(1)
    })
})

describe('AppBridgePairings', () => {
    it('mints a token only after the web user and the plugin both confirm', () => {
        const service = createService()
        const started = service.pairings.start('rhino', 'DESK-1')!
        expect(started.code).toMatch(/^\d{6}$/)

        expect(service.pairings.claim(started.pairingId, started.claimSecret, true)).toEqual({ ok: true, response: { status: 'pending' } })
        expect(service.pairings.confirm('alice', started.code, 'Desk')).toMatchObject({ ok: true, app: 'rhino' })

        const shown = service.pairings.claim(started.pairingId, started.claimSecret, false)
        expect(shown).toEqual({ ok: true, response: { status: 'awaiting_confirmation', account: 'alice', label: 'Desk' } })
        expect(service.store.listTokens('alice')).toHaveLength(0)

        const paired = service.pairings.claim(started.pairingId, started.claimSecret, true)
        if (!paired.ok || paired.response.status !== 'paired') throw new Error('expected paired')
        expect(service.authenticate(paired.response.token)?.namespace).toBe('alice')
        // One-shot: the pairing is gone.
        expect(service.pairings.claim(started.pairingId, started.claimSecret, true)).toEqual({ ok: false, reason: 'not_found' })
    })

    it('needs the claim secret, and a code can be confirmed only once', () => {
        const service = createService()
        const started = service.pairings.start('revit', 'DESK-2')!

        expect(service.pairings.claim(started.pairingId, 'wrong', true).ok).toBe(false)
        expect(service.pairings.confirm('alice', started.code, 'Desk').ok).toBe(true)
        expect(service.pairings.confirm('bob', started.code, 'Other')).toEqual({ ok: false, reason: 'invalid_code' })
    })

    it('rate limits code guessing per namespace', () => {
        const service = createService()
        const results = Array.from({ length: 12 }, () => service.pairings.confirm('mallory', '000000', 'x'))
        expect(results.some((result) => !result.ok && result.reason === 'rate_limited')).toBe(true)
        // Another namespace is unaffected.
        expect(service.pairings.confirm('alice', '000000', 'x')).toEqual({ ok: false, reason: 'invalid_code' })
    })
})
