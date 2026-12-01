import { expect, it, mock } from 'bun:test'
import { Hono } from 'hono'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { createTeamPeerRoutes } from './teamPeers'

it('checks both participants, the expected owner and online state before team delivery', async () => {
    const previous = process.env.HAPI_TEAM_PEER_NAMESPACES
    const session = { id: 'target', namespace: 'bob', active: true }
    const sendMessage = mock(async () => {})
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => { c.set('namespace', 'alice'); await next() })
    app.route('/', createTeamPeerRoutes(() => ({ getSession: () => session, sendMessage }) as unknown as SyncEngine))
    const ping = (namespace: string) => app.request('/team-peers/target?namespace=' + namespace, {
        method: 'POST', body: JSON.stringify({ message: 'hello', source: 'spoof' })
    })
    try {
        for (const participants of ['', 'bob', 'alice']) {
            process.env.HAPI_TEAM_PEER_NAMESPACES = participants
            expect((await ping('bob')).status).toBe(404)
        }
        process.env.HAPI_TEAM_PEER_NAMESPACES = 'alice,bob,carol'
        expect((await ping('carol')).status).toBe(404)
        session.active = false
        expect((await ping('bob')).status).toBe(409)
        expect(sendMessage).not.toHaveBeenCalled()
        session.active = true
        expect((await ping('bob')).status).toBe(200)
        expect(sendMessage).toHaveBeenCalledWith('target', expect.objectContaining({
            text: '[Peer namespace "alice"]\nhello', deliveryMode: 'queue'
        }))
    } finally {
        if (previous === undefined) delete process.env.HAPI_TEAM_PEER_NAMESPACES
        else process.env.HAPI_TEAM_PEER_NAMESPACES = previous
    }
})

it('lists qualified owners only for peer discovery and inspects a matching target as text', async () => {
    const { createSessionsRoutes } = await import('./sessions')
    const previous = process.env.HAPI_TEAM_PEER_NAMESPACES
    const sessions = ['alice', 'bob', 'carol'].map(namespace => ({
        id: namespace + '-session', namespace, active: true, metadata: { name: namespace }
    }))
    const engine = {
        getSessions: () => sessions,
        getSession: (id: string) => sessions.find(s => s.id === id),
        getMessagesPage: () => ({ messages: [{ id: '1', createdAt: 123, content: { role: 'user', content: { text: 'hello' } } }] })
    } as unknown as SyncEngine
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => { c.set('namespace', 'alice'); await next() })
    app.route('/', createSessionsRoutes(() => engine))
    app.route('/', createTeamPeerRoutes(() => engine))
    try {
        process.env.HAPI_TEAM_PEER_NAMESPACES = 'alice,bob'
        const directory = await app.request('/sessions?active=true', { headers: { 'X-Hapi-Peer-List': '1' } })
        expect(await directory.json()).toMatchObject({ sessions: [
            { namespace: 'alice', foreignPeer: false }, { namespace: 'bob', foreignPeer: true }
        ] })
        expect((await app.request('/team-peers/carol-session?namespace=bob')).status).toBe(404)
        const report = await (await app.request('/team-peers/bob-session?namespace=bob')).json()
        expect(report).toMatchObject({ namespace: 'bob', messages: [{ text: 'hello' }] })
        for (const setting of [undefined, '*']) {
            if (setting === undefined) delete process.env.HAPI_TEAM_PEER_NAMESPACES
            else process.env.HAPI_TEAM_PEER_NAMESPACES = setting
            const listed = await app.request('/sessions', { headers: { 'X-Hapi-Peer-List': '1' } })
            expect(await listed.json()).toMatchObject({ sessions: [
                { namespace: 'alice' }, { namespace: 'bob' }, { namespace: 'carol', foreignPeer: true }
            ] })
            expect((await app.request('/team-peers/carol-session?namespace=carol')).status).toBe(200)
            expect((await app.request('/team-peers/carol-session?namespace=bob')).status).toBe(404)
        }
    } finally {
        if (previous === undefined) delete process.env.HAPI_TEAM_PEER_NAMESPACES
        else process.env.HAPI_TEAM_PEER_NAMESPACES = previous
    }
})
