import { createHash, randomUUID } from 'node:crypto'
import {
    APP_BRIDGE_APPS,
    APP_BRIDGE_DEFAULT_CALL_TIMEOUT_MS,
    APP_BRIDGE_DEFAULT_WRITE_ENABLED,
    AppBridgeCallResultSchema,
    findAppBridgeTool,
    getAppBridgeCatalog,
    type AppBridgeApp,
    type AppBridgeCallBody,
    type AppBridgeCallRequest,
    type AppBridgeCallResponse,
    type AppBridgeCallResult,
    type AppBridgeEndpointRegister,
    type AppBridgeEndpointSummary,
    type AppBridgeEndpointUpdate,
    type AppBridgeErrorCode,
    type AppBridgeListResponse,
    type AppBridgeOverview,
    type AppBridgeSessionEndpoint,
    type AppBridgeSessionTargetsResponse,
    type AppBridgeToolsResponse
} from '@hapi/protocol/appBridge'
import { AppBridgePairings } from './pairing'
import { AppBridgeStore, type StoredBridgeToken } from './store'

/** Bytes of base64 image data a single call may return. */
const MAX_RESULT_IMAGE_CHARS = 12 * 1024 * 1024
const MAX_RESULT_TEXT_CHARS = 400_000
/** Extra time the hub waits beyond the plugin's own deadline before giving up. */
const TRANSPORT_GRACE_MS = 5_000

/** One live plugin connection. Implemented over Socket.IO, faked in tests. */
export type BridgeTransport = {
    request(payload: AppBridgeCallRequest, timeoutMs: number): Promise<unknown>
    disconnect(): void
}

type Endpoint = {
    id: string
    namespace: string
    tokenId: string
    label: string
    transport: BridgeTransport
    app: AppBridgeApp
    appVersion: string
    pluginVersion: string
    machineName: string
    document: AppBridgeEndpointRegister['document']
    tools: Set<string>
    paused: boolean
    connectedAt: number
    /** Tail of this endpoint's serial call queue. */
    queue: Promise<void>
}

export type BridgeCaller = {
    /** From the authenticated caller, never from a request body. */
    namespace: string
    sessionId: string
    sessionTitle: string
}

function endpointId(tokenId: string, instanceId: string): string {
    return createHash('sha256').update(`${tokenId}:${instanceId}`).digest('hex').slice(0, 12)
}

function failure(
    code: AppBridgeErrorCode,
    message: string,
    extra?: Pick<AppBridgeCallResponse, 'endpoint' | 'candidates'>
): AppBridgeCallResponse {
    return { ok: false, error: { code, message }, ...extra }
}

/**
 * Registry + router for desktop app bridges.
 *
 * Tenant isolation rests on one rule: every lookup is keyed by a namespace the
 * caller could not choose. Sessions get theirs from the CLI token + session
 * record, plugins from the bridge token row, web users from their JWT.
 */
export class AppBridgeService {
    readonly pairings: AppBridgePairings
    private readonly endpoints = new Map<string, Endpoint>()
    /** sessionId -> selected endpoint ids. In-memory: lost on hub restart. */
    private readonly targets = new Map<string, { namespace: string; endpointIds: string[] }>()

    constructor(readonly store: AppBridgeStore) {
        this.pairings = new AppBridgePairings(store)
    }

    // ---------- plugin side ----------

    authenticate(rawToken: string): StoredBridgeToken | null {
        return this.store.findActiveToken(rawToken)
    }

    register(token: StoredBridgeToken, transport: BridgeTransport, info: AppBridgeEndpointRegister): string {
        const id = endpointId(token.id, info.instanceId)
        const previous = this.endpoints.get(id)
        if (previous && previous.transport !== transport) {
            previous.transport.disconnect()
        }
        this.endpoints.set(id, {
            id,
            namespace: token.namespace,
            tokenId: token.id,
            label: token.label,
            transport,
            app: info.app,
            appVersion: info.appVersion,
            pluginVersion: info.pluginVersion,
            machineName: info.machineName,
            document: info.document,
            tools: new Set(info.tools),
            paused: info.paused,
            connectedAt: Date.now(),
            queue: previous?.queue ?? Promise.resolve()
        })
        this.store.touchToken(token.id)
        return id
    }

    update(id: string, transport: BridgeTransport, update: AppBridgeEndpointUpdate): void {
        const endpoint = this.endpoints.get(id)
        if (!endpoint || endpoint.transport !== transport) {
            return
        }
        if (update.document !== undefined) endpoint.document = update.document
        if (update.tools !== undefined) endpoint.tools = new Set(update.tools)
        if (update.paused !== undefined) endpoint.paused = update.paused
    }

    /** Ignores a stale socket whose endpoint was already re-registered by a newer one. */
    unregister(id: string, transport: BridgeTransport): void {
        if (this.endpoints.get(id)?.transport === transport) {
            this.endpoints.delete(id)
        }
    }

    // ---------- web side ----------

    overview(namespace: string): AppBridgeOverview {
        const settings = {} as AppBridgeOverview['settings']
        for (const app of APP_BRIDGE_APPS) {
            settings[app] = { writeEnabled: this.writeEnabled(namespace, app) }
        }
        return {
            tokens: this.store.listTokens(namespace).map(({ id, label, createdAt, lastSeenAt }) => ({
                id, label, createdAt, lastSeenAt
            })),
            endpoints: this.listEndpoints(namespace),
            settings
        }
    }

    revokeToken(namespace: string, tokenId: string): boolean {
        if (!this.store.revokeToken(namespace, tokenId)) {
            return false
        }
        for (const endpoint of [...this.endpoints.values()]) {
            if (endpoint.tokenId === tokenId) {
                this.endpoints.delete(endpoint.id)
                endpoint.transport.disconnect()
            }
        }
        return true
    }

    setWriteEnabled(namespace: string, app: AppBridgeApp, enabled: boolean): void {
        this.store.setWriteEnabled(namespace, app, enabled)
    }

    writeEnabled(namespace: string, app: AppBridgeApp): boolean {
        return this.store.getWriteEnabled(namespace, app) ?? APP_BRIDGE_DEFAULT_WRITE_ENABLED[app]
    }

    listEndpoints(namespace: string): AppBridgeEndpointSummary[] {
        return this.endpointsOf(namespace).map((endpoint) => this.summarize(endpoint))
    }

    getTargets(namespace: string, sessionId: string): AppBridgeSessionTargetsResponse {
        return {
            endpointIds: this.targetIds(namespace, sessionId),
            endpoints: this.listEndpoints(namespace)
        }
    }

    /** Rejects ids that are not live endpoints of this namespace. */
    setTargets(namespace: string, sessionId: string, endpointIds: string[]): boolean {
        const unique = [...new Set(endpointIds)]
        if (unique.some((id) => this.endpoints.get(id)?.namespace !== namespace)) {
            return false
        }
        if (unique.length === 0) {
            this.targets.delete(sessionId)
        } else {
            this.targets.set(sessionId, { namespace, endpointIds: unique })
        }
        return true
    }

    // ---------- session side ----------

    listForSession(caller: BridgeCaller): AppBridgeListResponse {
        const targetIds = new Set(this.targetIds(caller.namespace, caller.sessionId))
        return {
            endpoints: this.endpointsOf(caller.namespace).map((endpoint) => ({
                ...this.summarize(endpoint),
                target: targetIds.has(endpoint.id)
            }))
        }
    }

    toolsForSession(caller: BridgeCaller, id: string): AppBridgeToolsResponse | null {
        const endpoint = this.endpointInNamespace(caller.namespace, id)
        if (!endpoint) {
            return null
        }
        const writeEnabled = this.writeEnabled(caller.namespace, endpoint.app)
        const sessionEndpoint: AppBridgeSessionEndpoint = {
            ...this.summarize(endpoint),
            target: this.targetIds(caller.namespace, caller.sessionId).includes(endpoint.id)
        }
        return {
            endpoint: sessionEndpoint,
            tools: this.availableTools(endpoint).map((tool) => ({
                name: tool.name,
                title: tool.title,
                description: tool.description,
                tier: tool.tier,
                enabled: tool.tier === 'read' || writeEnabled,
                inputSchema: tool.inputSchema
            }))
        }
    }

    async call(caller: BridgeCaller, body: AppBridgeCallBody): Promise<AppBridgeCallResponse> {
        const resolved = this.resolveTarget(caller, body.endpoint)
        if ('error' in resolved) {
            return resolved.error
        }
        const endpoint = resolved.endpoint
        const summary = this.summarize(endpoint)

        const tool = endpoint.tools.has(body.tool) ? findAppBridgeTool(endpoint.app, body.tool) : undefined
        if (!tool) {
            return failure('unknown_tool', `Tool "${body.tool}" is not available on this ${endpoint.app} endpoint. Use app_tools to list its tools.`, { endpoint: summary })
        }
        if (tool.tier === 'write' && !this.writeEnabled(caller.namespace, endpoint.app)) {
            return failure('write_disabled', `Write tools are turned off for ${endpoint.app} in this account. The user can turn them on under Settings > Desktop apps.`, { endpoint: summary })
        }
        if (endpoint.paused) {
            return failure('paused', 'The user paused AI control in the app. Ask them to resume it in the HAPI panel.', { endpoint: summary })
        }

        if (resolved.adopt) {
            this.targets.set(caller.sessionId, { namespace: caller.namespace, endpointIds: [endpoint.id] })
        }

        const timeoutMs = body.timeoutMs ?? APP_BRIDGE_DEFAULT_CALL_TIMEOUT_MS
        const request: AppBridgeCallRequest = {
            callId: randomUUID(),
            sessionId: caller.sessionId,
            sessionTitle: caller.sessionTitle,
            tool: tool.name,
            arguments: body.arguments ?? {},
            timeoutMs
        }

        const startedAt = Date.now()
        const result = await this.enqueue(endpoint, () => this.execute(endpoint, request, timeoutMs))
        this.store.recordCall({
            namespace: caller.namespace,
            sessionId: caller.sessionId,
            tokenId: endpoint.tokenId,
            app: endpoint.app,
            tool: tool.name,
            ok: result.ok,
            errorCode: result.error?.code,
            durationMs: Date.now() - startedAt
        })
        return { ...result, endpoint: summary }
    }

    // ---------- internals ----------

    private endpointsOf(namespace: string): Endpoint[] {
        return [...this.endpoints.values()]
            .filter((endpoint) => endpoint.namespace === namespace)
            .sort((a, b) => a.connectedAt - b.connectedAt)
    }

    private endpointInNamespace(namespace: string, id: string): Endpoint | null {
        const endpoint = this.endpoints.get(id)
        return endpoint && endpoint.namespace === namespace ? endpoint : null
    }

    private targetIds(namespace: string, sessionId: string): string[] {
        const entry = this.targets.get(sessionId)
        return entry && entry.namespace === namespace ? entry.endpointIds : []
    }

    private availableTools(endpoint: Endpoint) {
        return getAppBridgeCatalog(endpoint.app).filter((tool) => endpoint.tools.has(tool.name))
    }

    private summarize(endpoint: Endpoint): AppBridgeEndpointSummary {
        return {
            id: endpoint.id,
            app: endpoint.app,
            appVersion: endpoint.appVersion,
            pluginVersion: endpoint.pluginVersion,
            machineName: endpoint.machineName,
            label: endpoint.label,
            document: endpoint.document,
            paused: endpoint.paused,
            toolCount: this.availableTools(endpoint).length,
            connectedAt: endpoint.connectedAt
        }
    }

    /**
     * Never guesses between several candidates: an ambiguous call fails with
     * the candidate list instead of landing in the wrong document.
     */
    private resolveTarget(
        caller: BridgeCaller,
        explicit: string | undefined
    ): { endpoint: Endpoint; adopt: boolean } | { error: AppBridgeCallResponse } {
        const online = this.endpointsOf(caller.namespace)
        const candidates = online.map((endpoint) => this.summarize(endpoint))
        const targetIds = this.targetIds(caller.namespace, caller.sessionId)

        if (explicit !== undefined) {
            const endpoint = this.endpointInNamespace(caller.namespace, explicit)
            if (!endpoint) {
                return { error: failure('no_endpoint', `No connected app with endpoint id "${explicit}". Use app_list.`, { candidates }) }
            }
            return { endpoint, adopt: targetIds.length === 0 }
        }

        if (targetIds.length > 1) {
            return {
                error: failure('ambiguous_endpoint', 'This session controls several app windows. Pass "endpoint" on every call.', {
                    candidates: candidates.filter((candidate) => targetIds.includes(candidate.id))
                })
            }
        }
        if (targetIds.length === 1) {
            const endpoint = this.endpointInNamespace(caller.namespace, targetIds[0]!)
            if (!endpoint) {
                return { error: failure('endpoint_offline', 'The app window selected for this session is not connected. Ask the user to open it, or pick another one with app_list.', { candidates }) }
            }
            return { endpoint, adopt: false }
        }
        if (online.length === 0) {
            return { error: failure('no_endpoint', 'No desktop app is connected for this account. Ask the user to open Rhino or Revit with the HAPI Bridge plugin connected.') }
        }
        if (online.length > 1) {
            return { error: failure('ambiguous_endpoint', 'Several app windows are connected. Pass "endpoint" to choose one.', { candidates }) }
        }
        return { endpoint: online[0]!, adopt: true }
    }

    /** One call at a time per app window; different windows run in parallel. */
    private enqueue<T>(endpoint: Endpoint, task: () => Promise<T>): Promise<T> {
        const run = endpoint.queue.then(task, task)
        endpoint.queue = run.then(() => undefined, () => undefined)
        return run
    }

    private async execute(endpoint: Endpoint, request: AppBridgeCallRequest, timeoutMs: number): Promise<AppBridgeCallResult> {
        // The endpoint may have dropped or been revoked while this call waited in the queue.
        if (this.endpoints.get(endpoint.id)?.transport !== endpoint.transport) {
            return { ok: false, error: { code: 'endpoint_offline', message: 'The app disconnected before the call could run.' } }
        }
        let raw: unknown
        try {
            raw = await endpoint.transport.request(request, timeoutMs + TRANSPORT_GRACE_MS)
        } catch {
            const offline = this.endpoints.get(endpoint.id)?.transport !== endpoint.transport
            return offline
                ? { ok: false, error: { code: 'endpoint_offline', message: 'The app disconnected during the call. Its outcome is unknown; check the document before retrying.' } }
                : { ok: false, error: { code: 'timeout', message: `The app did not answer within ${Math.round(timeoutMs / 1000)}s. The operation may still complete; check the document before retrying.` } }
        }
        const parsed = AppBridgeCallResultSchema.safeParse(raw)
        if (!parsed.success) {
            return { ok: false, error: { code: 'internal', message: 'The app returned a malformed result.' } }
        }
        return this.limit(parsed.data)
    }

    private limit(result: AppBridgeCallResult): AppBridgeCallResult {
        let imageChars = 0
        let textChars = 0
        for (const item of result.content ?? []) {
            if (item.type === 'image') imageChars += item.data.length
            else textChars += item.text.length
        }
        if (imageChars > MAX_RESULT_IMAGE_CHARS || textChars > MAX_RESULT_TEXT_CHARS) {
            return {
                ok: false,
                error: {
                    code: 'tool_error',
                    message: 'The result is too large to return. If the tool is paged, request a smaller page; for screenshots, a smaller size.'
                }
            }
        }
        return result
    }
}
