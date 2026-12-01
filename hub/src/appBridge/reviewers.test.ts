import { describe, expect, it } from 'bun:test'
import { createHmac } from 'node:crypto'
import { AppBridgeService } from './service'
import { AppBridgeStore } from './store'
import { PortalReviewerSync, portalSyncSignature } from './reviewers'

type Seen = { url: string; headers: Record<string, string>; body: { hubUrl: string; timestamp: number; nonce: string } }

function portal(respond: (seen: Seen) => Response | Promise<Response>) {
    const seen: Seen[] = []
    const impl = (async (url: string, init: RequestInit) => {
        const entry = { url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) }
        seen.push(entry)
        return respond(entry)
    }) as unknown as typeof fetch
    return { seen, impl }
}

const ok = (reviewers: unknown) => new Response(JSON.stringify({ hubId: 'h', reviewers, generatedAt: 1 }), { status: 200 })

function sync(store: AppBridgeStore, impl: typeof fetch, now = () => 1_000_000) {
    return new PortalReviewerSync({
        url: 'https://portal.example/api/hub-sync/app-bridge-reviewers',
        hubUrl: 'https://hub.example',
        token: 'base-token',
        store,
        fetch: impl,
        now
    })
}

describe('portal reviewer sync', () => {
    it('signs exactly the agreed message with the hub token', async () => {
        const { seen, impl } = portal(() => ok(['jovian']))
        await sync(new AppBridgeStore(':memory:'), impl).refresh()
        const { headers, body } = seen[0]!
        const expected = createHmac('sha256', 'base-token')
            .update(`air-portal-hub-sync/1\nhttps://hub.example\n${body.timestamp}\n${body.nonce}`)
            .digest('hex')
        expect(headers['x-hub-signature']).toBe(`v1=${expected}`)
        expect(body.hubUrl).toBe('https://hub.example')
        expect(body.nonce).toMatch(/^[0-9a-f]{32}$/)
        expect(JSON.stringify(seen[0])).not.toContain('base-token')
        // Cross-check vector shared with AIRPortal's tests.
        expect(portalSyncSignature('tok', 'https://h', 1700000000000, 'abcd')).toBe(
            createHmac('sha256', 'tok').update('air-portal-hub-sync/1\nhttps://h\n1700000000000\nabcd').digest('hex')
        )
    })

    it('makes portal reviewers able to review, alongside the hub list', async () => {
        const store = new AppBridgeStore(':memory:')
        const { impl } = portal(() => ok(['hfeng']))
        const portalSync = sync(store, impl)
        const service = new AppBridgeService(store, { mcpReviewers: ['jovian'], portalReviewers: portalSync })
        expect(service.isMcpReviewer('hfeng')).toBe(false)
        await portalSync.refresh()
        expect(service.isMcpReviewer('hfeng')).toBe(true)
        expect(service.isMcpReviewer('jovian')).toBe(true)
        expect(service.isMcpReviewer('default')).toBe(false)
        expect(service.reviewerSync()).toMatchObject({ hubReviewers: ['jovian'], portal: { configured: true, reviewers: ['hfeng'], lastError: null } })
    })

    it('keeps the last good list when the portal fails or answers oddly', async () => {
        const store = new AppBridgeStore(':memory:')
        let mode: 'ok' | 'down' | '401' | 'odd' = 'ok'
        const { impl } = portal(() => {
            if (mode === 'down') throw new Error('ECONNREFUSED')
            if (mode === '401') return new Response('{"error":"unauthorized"}', { status: 401 })
            if (mode === 'odd') return ok('nope')
            return ok(['hfeng'])
        })
        const portalSync = sync(store, impl)
        await portalSync.refresh()
        for (const next of ['down', '401', 'odd'] as const) {
            mode = next
            await portalSync.refresh()
            expect(portalSync.has('hfeng')).toBe(true)
            expect(portalSync.status().lastError).toBeTruthy()
        }
        // A restarted hub starts from the cached list.
        expect(sync(store, impl).has('hfeng')).toBe(true)
    })

    it('an empty portal list removes reviewers', async () => {
        let list = ['hfeng']
        const { impl } = portal(() => ok(list))
        const portalSync = sync(new AppBridgeStore(':memory:'), impl)
        await portalSync.refresh()
        list = []
        await portalSync.refresh()
        expect(portalSync.has('hfeng')).toBe(false)
    })

    it('throttles on-demand refreshes and shares an in-flight request', async () => {
        let clock = 1_000_000
        const { seen, impl } = portal(() => ok([]))
        const portalSync = sync(new AppBridgeStore(':memory:'), impl, () => clock)
        await Promise.all([portalSync.refresh(), portalSync.refresh()])
        expect(seen).toHaveLength(1)
        await portalSync.refreshIfStale()
        expect(seen).toHaveLength(1)
        clock += 61_000
        await portalSync.refreshIfStale()
        expect(seen).toHaveLength(2)
    })

    it('without portal or env reviewers only `default` may review; with portal configured it may not', () => {
        const store = new AppBridgeStore(':memory:')
        expect(new AppBridgeService(store).isMcpReviewer('default')).toBe(true)
        const { impl } = portal(() => ok([]))
        expect(new AppBridgeService(store, { portalReviewers: sync(store, impl) }).isMcpReviewer('default')).toBe(false)
    })
})
