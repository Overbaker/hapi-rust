import { Hono } from 'hono'
import { extractAssistantPlainText, extractUserPlainText, isObject } from '@hapi/protocol'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'

export function teamNamespaceFilter(): (namespace: string) => boolean {
    const configured = process.env.HAPI_TEAM_PEER_NAMESPACES?.trim()
    if (configured === undefined || configured === '*') return () => true
    const allowed = new Set(configured.split(',').map(name => name.trim()).filter(Boolean))
    return namespace => allowed.has(namespace)
}

export function createTeamPeerRoutes(getEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('/team-peers/:id', async (c, next) => {
        const participates = teamNamespaceFilter()
        const target = c.req.query('namespace')
        const source = c.get('namespace')
        if (!target || target === source || !participates(source) || !participates(target)) {
            return c.json({ error: 'Peer unavailable' }, 404)
        }
        return next()
    })
    app.get('/team-peers/:id', c => {
        const engine = getEngine()
        const session = engine?.getSession(c.req.param('id'))
        if (!engine || !session || session.namespace !== c.req.query('namespace')) return c.json({ error: 'Peer unavailable' }, 404)
        const limit = Number(c.req.query('limit') ?? 30)
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) return c.json({ error: 'Invalid limit' }, 400)
        const messages = engine.getMessagesPage(session.id, { limit }).messages.flatMap(row => {
            const body = row.content
            if (!isObject(body)) return []
            const inner = body.content
            const userText = isObject(inner) && typeof inner.text === 'string' ? inner.text : inner
            const value = body.role === 'user' ? extractUserPlainText(userText)
                : body.role === 'agent' || body.role === 'assistant' ? extractAssistantPlainText(body.content) : null
            return value ? [{ id: row.id, role: body.role, text: value.slice(0, 1200), createdAt: row.createdAt }] : []
        })
        return c.json({
            sessionId: session.id, namespace: session.namespace, foreignPeer: true,
            name: session.metadata?.name ?? session.id, active: session.active, thinking: Boolean(session.thinking),
            updatedAt: session.updatedAt, flavor: session.metadata?.flavor ?? null, machine: session.metadata?.machineId ?? null,
            path: session.metadata?.path ?? null, lifecycleState: session.metadata?.lifecycleState ?? null, messages
        })
    })
    app.post('/team-peers/:id', async c => {
        const body = await c.req.json().catch(() => null)
        if (typeof body?.message !== 'string' || !body.message.trim()) return c.json({ error: 'Message required' }, 400)
        const engine = getEngine()
        const session = engine?.getSession(c.req.param('id'))
        if (!engine || !session || session.namespace !== c.req.query('namespace')) return c.json({ error: 'Peer unavailable' }, 404)
        if (!session.active || session.metadata?.hibernation) return c.json({ error: 'Peer is offline' }, 409)
        const localId = 'ping-peer-' + crypto.randomUUID()
        await engine.sendMessage(session.id, { text: '[Peer namespace ' + JSON.stringify(c.get('namespace')) + ']\n' + body.message,
            localId, deliveryMode: 'queue' })
        return c.json({ sessionId: session.id, name: session.namespace + ' / ' + (session.metadata?.name ?? session.id),
            localId, resumed: false, delivery: 'accepted' })
    })
    return app
}
