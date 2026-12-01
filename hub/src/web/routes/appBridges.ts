import { Hono } from 'hono'
import {
    AppBridgeCallBodySchema,
    AppBridgeMcpBulkReviewSchema,
    AppBridgeMcpReviewDecisionSchema,
    AppBridgeMcpServerSettingsUpdateSchema,
    AppBridgePairClaimRequestSchema,
    AppBridgePairConfirmRequestSchema,
    AppBridgePairStartRequestSchema,
    AppBridgeSettingsUpdateSchema,
    AppBridgeTargetsSchema
} from '@hapi/protocol/appBridge'
import { getAppBridge, type BridgeCaller } from '../../appBridge'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'

type CliEnv = { Variables: { namespace: string } }

const NOT_READY = { error: 'Not ready' } as const

/**
 * `/bridge/pair/*` — reached by a plugin that has no credential yet. No
 * namespace is involved here; the web confirm step supplies it.
 */
export function createBridgePairingRoutes(): Hono {
    const app = new Hono()

    app.post('/pair/start', async (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const parsed = AppBridgePairStartRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        const started = service.pairings.start(parsed.data.app, parsed.data.machineName)
        if (!started) return c.json({ error: 'Too many pending pairings' }, 429)
        return c.json(started)
    })

    app.post('/pair/claim', async (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const parsed = AppBridgePairClaimRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        const result = service.pairings.claim(parsed.data.pairingId, parsed.data.claimSecret, parsed.data.confirm === true)
        if (!result.ok) return c.json({ error: 'Pairing not found or expired' }, 404)
        return c.json(result.response)
    })

    return app
}

/** `/api/*` — signed-in web users; namespace comes from the JWT. */
export function createAppBridgeWebRoutes(getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/app-bridges', async (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        await service.refreshReviewersIfStale()
        return c.json(service.overview(c.get('namespace')))
    })

    app.post('/app-bridges/pair', async (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const parsed = AppBridgePairConfirmRequestSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        const result = service.pairings.confirm(c.get('namespace'), parsed.data.code, parsed.data.label)
        if (!result.ok) {
            return result.reason === 'rate_limited'
                ? c.json({ error: 'Too many attempts. Try again in a few minutes.', code: result.reason }, 429)
                : c.json({ error: 'Code not found or expired.', code: result.reason }, 404)
        }
        return c.json({ ok: true, app: result.app, machineName: result.machineName })
    })

    app.delete('/app-bridges/:id', (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        if (!service.revokeToken(c.get('namespace'), c.req.param('id'))) {
            return c.json({ error: 'Not found' }, 404)
        }
        return c.json({ ok: true })
    })

    app.put('/app-bridges/settings', async (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const parsed = AppBridgeSettingsUpdateSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        service.updateSettings(c.get('namespace'), parsed.data.app, parsed.data)
        return c.json(service.overview(c.get('namespace')))
    })

    // Third-party MCP tool review. Hub admins only (HAPI_APP_BRIDGE_ADMINS).
    app.get('/app-bridges/mcp-review', async (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        await service.refreshReviewersIfStale()
        if (!service.isMcpReviewer(c.get('namespace'))) return c.json({ error: 'Not allowed' }, 403)
        return c.json(service.mcpReview())
    })

    app.post('/app-bridges/mcp-review', async (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const namespace = c.get('namespace')
        if (!service.isMcpReviewer(namespace)) return c.json({ error: 'Not allowed' }, 403)
        const parsed = AppBridgeMcpReviewDecisionSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        if (!service.decideMcpTool(namespace, parsed.data)) return c.json({ error: 'Tool version not found' }, 404)
        return c.json(service.mcpReview())
    })

    app.post('/app-bridges/mcp-review/bulk', async (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const namespace = c.get('namespace')
        if (!service.isMcpReviewer(namespace)) return c.json({ error: 'Not allowed' }, 403)
        const parsed = AppBridgeMcpBulkReviewSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        const result = service.decideMcpToolsBulk(namespace, parsed.data)
        if (!result.ok) return c.json({ error: 'Tool version not found', unknown: result.unknown }, 404)
        return c.json(service.mcpReview())
    })

    app.put('/app-bridges/mcp-review/server-settings', async (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const namespace = c.get('namespace')
        if (!service.isMcpReviewer(namespace)) return c.json({ error: 'Not allowed' }, 403)
        const parsed = AppBridgeMcpServerSettingsUpdateSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        const carriedOverCount = service.setMcpCarryOver(namespace, parsed.data.serverId, parsed.data.carryOverApprovals)
        return c.json({ ...service.mcpReview(), carriedOverCount })
    })

    const resolveSession = (sessionId: string, namespace: string): string | null => {
        const access = getSyncEngine()?.resolveSessionAccess(sessionId, namespace)
        return access?.ok ? access.sessionId : null
    }

    app.get('/sessions/:id/app-targets', (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const namespace = c.get('namespace')
        const sessionId = resolveSession(c.req.param('id'), namespace)
        if (!sessionId) return c.json({ error: 'Session not found' }, 404)
        return c.json(service.getTargets(namespace, sessionId))
    })

    app.put('/sessions/:id/app-targets', async (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const namespace = c.get('namespace')
        const sessionId = resolveSession(c.req.param('id'), namespace)
        if (!sessionId) return c.json({ error: 'Session not found' }, 404)
        const parsed = AppBridgeTargetsSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        if (!service.setTargets(namespace, sessionId, parsed.data.endpointIds)) {
            return c.json({ error: 'Unknown endpoint' }, 404)
        }
        return c.json(service.getTargets(namespace, sessionId))
    })

    return app
}

/**
 * `/cli/sessions/:id/apps*` — the hapi MCP server inside a session. Mounted
 * behind the `/cli` token middleware, which sets `namespace`; the session is
 * then checked against that namespace before anything is listed or called.
 */
export function registerAppBridgeCliRoutes(app: Hono<CliEnv>, getSyncEngine: () => SyncEngine | null): void {
    const resolveCaller = (sessionId: string, namespace: string): BridgeCaller | null => {
        const access = getSyncEngine()?.resolveSessionAccess(sessionId, namespace, { followRedirects: true })
        if (!access?.ok) return null
        const name = access.session.metadata?.name
        return {
            namespace,
            sessionId: access.sessionId,
            sessionTitle: typeof name === 'string' && name.trim() ? name.trim() : 'Untitled session'
        }
    }

    app.get('/sessions/:id/apps', (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const caller = resolveCaller(c.req.param('id'), c.get('namespace'))
        if (!caller) return c.json({ error: 'Session not found' }, 404)
        return c.json(service.listForSession(caller))
    })

    app.get('/sessions/:id/apps/:endpointId/tools', (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const caller = resolveCaller(c.req.param('id'), c.get('namespace'))
        if (!caller) return c.json({ error: 'Session not found' }, 404)
        const tools = service.toolsForSession(caller, c.req.param('endpointId'))
        if (!tools) return c.json({ error: 'Endpoint not found' }, 404)
        return c.json(tools)
    })

    app.post('/sessions/:id/apps/call', async (c) => {
        const service = getAppBridge()
        if (!service) return c.json(NOT_READY, 503)
        const caller = resolveCaller(c.req.param('id'), c.get('namespace'))
        if (!caller) return c.json({ error: 'Session not found' }, 404)
        const parsed = AppBridgeCallBodySchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        return c.json(await service.call(caller, parsed.data))
    })
}
