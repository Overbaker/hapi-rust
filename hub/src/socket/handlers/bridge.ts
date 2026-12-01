import {
    AppBridgeEndpointRegisterSchema,
    AppBridgeEndpointUpdateSchema,
    type AppBridgeCallRequest
} from '@hapi/protocol/appBridge'
import type { DefaultEventsMap, Namespace } from 'socket.io'
import type { SocketData } from '../socketTypes'
import type { AppBridgeService, BridgeTransport } from '../../appBridge'

const REGISTER_DEADLINE_MS = 15_000
const ALLOWED_EVENTS = new Set(['endpoint:register', 'endpoint:update'])

type Ack = (response: { ok: boolean; endpointId?: string; error?: string }) => void

function ack(callback: unknown, response: Parameters<Ack>[0]): void {
    if (typeof callback === 'function') {
        (callback as Ack)(response)
    }
}

/**
 * `/bridge`: the only channel a bridge token can reach. A plugin may register
 * one endpoint, update it, and answer calls; anything else drops the socket.
 */
type BridgeNamespace = Namespace<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>

export function registerBridgeNamespace(ns: BridgeNamespace, getService: () => AppBridgeService | null): void {
    ns.use((socket, next) => {
        const auth = socket.handshake.auth as Record<string, unknown> | undefined
        const raw = typeof auth?.token === 'string' ? auth.token : null
        const token = raw ? getService()?.authenticate(raw) : null
        if (!token) {
            return next(new Error('Invalid token'))
        }
        socket.data.bridgeToken = token
        socket.data.namespace = token.namespace
        next()
    })

    ns.on('connection', (socket) => {
        const service = getService()
        const token = socket.data.bridgeToken
        if (!service || !token) {
            socket.disconnect(true)
            return
        }

        let endpointId: string | null = null
        const transport: BridgeTransport = {
            request: (payload: AppBridgeCallRequest, timeoutMs: number) =>
                socket.timeout(timeoutMs).emitWithAck('call:request', payload),
            disconnect: () => socket.disconnect(true)
        }

        const registerDeadline = setTimeout(() => {
            if (!endpointId) socket.disconnect(true)
        }, REGISTER_DEADLINE_MS)

        socket.onAny((event: string) => {
            if (!ALLOWED_EVENTS.has(event)) {
                socket.disconnect(true)
            }
        })

        socket.on('endpoint:register', (payload: unknown, callback: unknown) => {
            const parsed = AppBridgeEndpointRegisterSchema.safeParse(payload)
            if (!parsed.success || endpointId) {
                ack(callback, { ok: false, error: 'Invalid registration' })
                socket.disconnect(true)
                return
            }
            try {
                endpointId = service.register(token, transport, parsed.data)
            } catch (error) {
                // Tell the plugin why (e.g. an unsigned or outdated catalog) before dropping it.
                ack(callback, { ok: false, error: error instanceof Error ? error.message : 'Registration refused' })
                socket.disconnect(true)
                return
            }
            clearTimeout(registerDeadline)
            ack(callback, { ok: true, endpointId })
        })

        socket.on('endpoint:update', (payload: unknown, callback: unknown) => {
            const parsed = AppBridgeEndpointUpdateSchema.safeParse(payload)
            if (!parsed.success || !endpointId) {
                ack(callback, { ok: false, error: 'Invalid update' })
                return
            }
            service.update(endpointId, transport, parsed.data)
            ack(callback, { ok: true, endpointId })
        })

        socket.on('disconnect', () => {
            clearTimeout(registerDeadline)
            if (endpointId) {
                service.unregister(endpointId, transport)
            }
        })
    })
}
