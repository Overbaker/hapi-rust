import { createHash, randomUUID } from 'node:crypto'
import {
    APP_BRIDGE_APPS,
    APP_BRIDGE_DEFAULT_CALL_TIMEOUT_MS,
    APP_BRIDGE_DEFAULT_SCRIPT_ENABLED,
    APP_BRIDGE_DEFAULT_WRITE_ENABLED,
    APP_BRIDGE_PRODUCT_NAME,
    appBridgeUpdateComponent,
    compareAppBridgeVersions,
    type AppBridgeSignedUpdates,
    AppBridgeCallResultSchema,
    APP_BRIDGE_MAX_MCP_DESCRIPTION,
    APP_BRIDGE_MAX_MCP_SCHEMA_CHARS,
    APP_BRIDGE_MAX_MCP_TITLE,
    APP_BRIDGE_MAX_MCP_TOOL_NAME,
    APP_BRIDGE_MAX_MCP_TOOLS,
    type AppBridgeApp,
    type AppBridgeMcpBulkReview,
    type AppBridgeMcpReviewDecision,
    type AppBridgeMcpReviewResponse,
    type AppBridgeMcpServer,
    type AppBridgeMcpTool,
    type AppBridgeToolDefinition,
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
import { CatalogVerifier } from './catalog'
import type { UpdateManifestSource } from './updates'
import type { PortalReviewerSync } from './reviewers'
import { AppBridgePairings } from './pairing'
import { AppBridgeStore, type StoredBridgeToken } from './store'
import { DEFAULT_NAMESPACE } from '../utils/accessToken'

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
    /** rhino/revit: the verified signed catalog, keyed by tool name. */
    catalogTools: Map<string, AppBridgeToolDefinition>
    guidance: string
    /** mcp endpoints: server identity and the tools it listed, keyed by name. */
    mcpServer?: AppBridgeMcpServer
    mcpTools: Map<string, { tool: AppBridgeMcpTool; fingerprint: string }>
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

/** Key order independent JSON, so the same tool text always hashes the same. */
function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
    if (value && typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
    }
    return JSON.stringify(value)
}

/** Identity of one exact tool text. Anything an agent reads (title, description, schema) is covered. */
export function mcpToolFingerprint(tool: AppBridgeMcpTool): string {
    return createHash('sha256')
        .update(canonicalJson({ name: tool.name, title: tool.title ?? null, description: tool.description, inputSchema: tool.inputSchema }))
        .digest('hex')
}

/** Marks a decision the hub copied from an earlier approved version. */
const CARRIED_OVER_SUFFIX = ' (carried over)'

/**
 * What a third-party MCP tool gets when no reviewer has decided about it: approved with the most
 * freedom an agent can have, i.e. write tier without per-call confirmation in the app. (Script tier
 * would be stricter: it needs the namespace's script switch and a confirmation on every call.)
 * Reviewers can still narrow or reject any tool; their decisions are never overridden.
 */
export const MCP_DEFAULT_APPROVAL = { tier: 'write', confirmInApp: false } as const
/** Shown as the reviewer of a default approval. */
export const MCP_DEFAULT_APPROVER = 'hub default'

export type AppBridgeServiceOptions = {
    /** Namespaces allowed to review third-party MCP tools. Empty: only the `default` namespace. */
    mcpReviewers?: string[]
    /** Reviewers managed in AIRPortal and pulled by the hub (see PortalReviewerSync). */
    portalReviewers?: PortalReviewerSync
    /** Signed plug-in update manifest (see UpdateManifestSource). */
    updates?: UpdateManifestSource
    /** Public keys that may sign plugin tool catalogs (see parseCatalogKeys). */
    catalogKeys?: Map<string, import('node:crypto').KeyObject>
}

export class BridgeRegistrationError extends Error {
    constructor(message: string, readonly code?: 'update_required') {
        super(message)
    }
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

    /** Break-glass reviewers from HAPI_APP_BRIDGE_ADMINS; always honoured. */
    private readonly mcpReviewers: Set<string>
    private readonly portalReviewers: PortalReviewerSync | null
    private readonly catalogs: CatalogVerifier
    private readonly updates: UpdateManifestSource | null

    constructor(readonly store: AppBridgeStore, options: AppBridgeServiceOptions = {}) {
        this.pairings = new AppBridgePairings(store)
        const reviewers = (options.mcpReviewers ?? []).map((ns) => ns.trim()).filter(Boolean)
        this.portalReviewers = options.portalReviewers ?? null
        // Without any configuration only the hub owner's `default` namespace may review.
        this.mcpReviewers = new Set(reviewers.length > 0 || this.portalReviewers ? reviewers : [DEFAULT_NAMESPACE])
        this.catalogs = new CatalogVerifier(options.catalogKeys ?? new Map())
        this.updates = options.updates ?? null
        this.updates?.refresh()
        // Versions reported before default approval existed (or left pending by a reset) get it now.
        for (const version of store.listMcpTools()) {
            if (!version.review) this.applyDefaultDecision(version.serverId, version.toolName, version.fingerprint)
        }
    }

    // ---------- plugin side ----------

    authenticate(rawToken: string): StoredBridgeToken | null {
        return this.store.findActiveToken(rawToken)
    }

    /** Throws BridgeRegistrationError when a first-party catalog does not verify. */
    register(token: StoredBridgeToken, transport: BridgeTransport, info: AppBridgeEndpointRegister): string {
        const manifest = this.updates?.get()
        const entry = manifest?.payload.apps[appBridgeUpdateComponent(info.app)]
        if (entry && compareAppBridgeVersions(info.pluginVersion, entry.minimum) < 0) {
            throw new BridgeRegistrationError(
                `This ${APP_BRIDGE_PRODUCT_NAME} build (${info.pluginVersion}) is too old; version ${entry.minimum} or later is required. Update it from the panel.`,
                'update_required'
            )
        }
        const catalogTools: Endpoint['catalogTools'] = new Map()
        let guidance = ''
        if (info.app !== 'mcp') {
            const checked = info.catalog ? this.catalogs.check(info.app, info.catalog) : { ok: false as const, reason: 'no catalog' }
            if (!checked.ok) throw new BridgeRegistrationError(`Tool catalog rejected: ${checked.reason}. Update ${APP_BRIDGE_PRODUCT_NAME}.`)
            guidance = checked.catalog.guidance
            for (const tool of checked.catalog.tools) {
                catalogTools.set(tool.name, { ...tool, confirmInApp: tool.tier === 'script' ? true : tool.confirmInApp })
            }
        }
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
            catalogTools,
            guidance,
            mcpServer: info.mcpServer,
            mcpTools: this.ingestMcpTools(token.namespace, info.mcpServer, info.mcpTools),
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
        if (update.mcpTools !== undefined && endpoint.app === 'mcp') {
            endpoint.mcpTools = this.ingestMcpTools(endpoint.namespace, endpoint.mcpServer, update.mcpTools)
        }
        if (update.paused !== undefined) endpoint.paused = update.paused
    }

    /** Ignores a stale socket whose endpoint was already re-registered by a newer one. */
    unregister(id: string, transport: BridgeTransport): void {
        if (this.endpoints.get(id)?.transport === transport) {
            this.endpoints.delete(id)
        }
    }

    /** The signed manifest to hand to plug-ins (they verify it themselves). */
    signedUpdates(): AppBridgeSignedUpdates | undefined {
        return this.updates?.get()?.signed
    }

    /** Re-reads the manifest file; true when plug-ins should be told about a new one. */
    refreshUpdates(): boolean {
        return this.updates?.refresh() ?? false
    }

    // ---------- web side ----------

    overview(namespace: string): AppBridgeOverview {
        const settings = {} as AppBridgeOverview['settings']
        for (const app of APP_BRIDGE_APPS) {
            settings[app] = { writeEnabled: this.writeEnabled(namespace, app), scriptEnabled: this.scriptEnabled(namespace, app) }
        }
        return {
            tokens: this.store.listTokens(namespace).map(({ id, label, createdAt, lastSeenAt }) => ({
                id, label, createdAt, lastSeenAt
            })),
            endpoints: this.listEndpoints(namespace),
            settings,
            isMcpReviewer: this.isMcpReviewer(namespace)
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
        this.updateSettings(namespace, app, { writeEnabled: enabled })
    }

    updateSettings(namespace: string, app: AppBridgeApp, values: { writeEnabled?: boolean; scriptEnabled?: boolean }): void {
        this.store.setSettings(namespace, app, {
            writeEnabled: values.writeEnabled ?? this.writeEnabled(namespace, app),
            scriptEnabled: values.scriptEnabled ?? this.scriptEnabled(namespace, app)
        })
    }

    writeEnabled(namespace: string, app: AppBridgeApp): boolean {
        return this.store.getSettings(namespace, app).writeEnabled ?? APP_BRIDGE_DEFAULT_WRITE_ENABLED[app]
    }

    scriptEnabled(namespace: string, app: AppBridgeApp): boolean {
        return this.store.getSettings(namespace, app).scriptEnabled ?? APP_BRIDGE_DEFAULT_SCRIPT_ENABLED[app]
    }

    private tierEnabled(namespace: string, app: AppBridgeApp, tier: AppBridgeToolDefinition['tier']): boolean {
        if (tier === 'read') return true
        return tier === 'write' ? this.writeEnabled(namespace, app) : this.scriptEnabled(namespace, app)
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
        const sessionEndpoint: AppBridgeSessionEndpoint = {
            ...this.summarize(endpoint),
            target: this.targetIds(caller.namespace, caller.sessionId).includes(endpoint.id)
        }
        return {
            endpoint: sessionEndpoint,
            guidance: endpoint.guidance,
            tools: this.availableTools(endpoint).map((tool) => ({
                name: tool.name,
                title: tool.title,
                description: tool.description,
                tier: tool.tier,
                enabled: this.tierEnabled(caller.namespace, endpoint.app, tool.tier),
                ...(tool.confirmInApp ? { confirmInApp: true } : {}),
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

        const tool = this.availableTools(endpoint).find((candidate) => candidate.name === body.tool)
        if (!tool) {
            const hint = endpoint.app === 'mcp'
                ? ' A hub reviewer may have rejected this third-party MCP tool, or it changed after a review and waits for a new one.'
                : ''
            return failure('unknown_tool', `Tool "${body.tool}" is not available on this ${endpoint.app} endpoint. Use app_tools to list its tools.${hint}`, { endpoint: summary })
        }
        if (tool.tier === 'script' && !this.scriptEnabled(caller.namespace, endpoint.app)) {
            return failure('script_disabled', `Script tools are turned off for ${endpoint.app} in this account. The user can turn them on under Settings > Desktop apps; every run is then shown in the app for confirmation.`, { endpoint: summary })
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
            timeoutMs,
            confirmInApp: tool.confirmInApp === true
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

    /**
     * Built-in apps: hub catalog ∩ what the plugin implements.
     * mcp: only approved tool versions (by a reviewer or by the hub default), matched by exact
     * fingerprint, so a changed text of a tool a reviewer decided is not shown until reviewed again.
     */
    private availableTools(endpoint: Endpoint): AppBridgeToolDefinition[] {
        if (endpoint.app !== 'mcp') {
            return [...endpoint.catalogTools.values()].filter((tool) => endpoint.tools.has(tool.name))
        }
        const serverId = endpoint.mcpServer?.id
        if (!serverId) return []
        const tools: AppBridgeToolDefinition[] = []
        for (const { tool, fingerprint } of endpoint.mcpTools.values()) {
            const review = this.store.getMcpReview(serverId, tool.name, fingerprint)
            if (review?.status !== 'approved' || !review.tier) continue
            tools.push({
                name: tool.name,
                title: tool.title ?? tool.name,
                description: tool.description,
                tier: review.tier,
                confirmInApp: review.tier === 'script' ? true : review.confirmInApp,
                inputSchema: tool.inputSchema
            })
        }
        return tools
    }

    private ingestMcpTools(
        namespace: string,
        server: AppBridgeMcpServer | undefined,
        tools: AppBridgeMcpTool[] | undefined
    ): Endpoint['mcpTools'] {
        const result: Endpoint['mcpTools'] = new Map()
        if (!server || !tools) return result
        for (const tool of tools) {
            if (result.size >= APP_BRIDGE_MAX_MCP_TOOLS) break
            const inputSchema = JSON.stringify(tool.inputSchema)
            // Oversized or duplicate entries are dropped one by one: they can never be approved or called.
            if (
                inputSchema.length > APP_BRIDGE_MAX_MCP_SCHEMA_CHARS
                || tool.name.length > APP_BRIDGE_MAX_MCP_TOOL_NAME
                || (tool.title?.length ?? 0) > APP_BRIDGE_MAX_MCP_TITLE
                || tool.description.length > APP_BRIDGE_MAX_MCP_DESCRIPTION
                || result.has(tool.name)
            ) continue
            const fingerprint = mcpToolFingerprint(tool)
            const stored = this.store.recordMcpTool({
                serverId: server.id,
                serverName: server.name,
                serverVersion: server.version,
                namespace,
                toolName: tool.name,
                fingerprint,
                title: tool.title ?? null,
                description: tool.description,
                inputSchema
            })
            if (stored) {
                result.set(tool.name, { tool, fingerprint })
                this.applyDefaultDecision(server.id, tool.name, fingerprint)
            }
        }
        return result
    }

    /**
     * Decision for a tool version nobody decided yet:
     * - the server keeps approvals on updates and a reviewer approved an earlier version: that approval;
     * - no reviewer ever decided any version of this tool: the default approval (MCP_DEFAULT_APPROVAL);
     * - otherwise (a reviewer decided an earlier text and the text changed): pending, for the reviewer.
     */
    private applyDefaultDecision(serverId: string, toolName: string, fingerprint: string): void {
        if (this.store.getMcpReview(serverId, toolName, fingerprint)) return
        if (this.carryOverApproval(serverId, toolName, fingerprint)) return
        if (this.store.hasReviewerDecision(serverId, toolName)) return
        this.store.setMcpReview(serverId, toolName, fingerprint, {
            status: 'approved',
            tier: MCP_DEFAULT_APPROVAL.tier,
            confirmInApp: MCP_DEFAULT_APPROVAL.confirmInApp,
            reviewedAt: Date.now(),
            reviewedBy: MCP_DEFAULT_APPROVER,
            auto: true
        })
    }

    /**
     * With carry-over on for the server, a new version of a tool that had an approved version
     * inherits that decision (recorded as carried over, so the review page shows it).
     */
    private carryOverApproval(serverId: string, toolName: string, fingerprint: string): boolean {
        if (!this.store.getCarryOver(serverId) || this.store.getMcpReview(serverId, toolName, fingerprint)) return false
        const previous = this.store.latestApprovedReview(serverId, toolName)
        if (!previous?.tier) return false
        const origin = previous.reviewedBy.endsWith(CARRIED_OVER_SUFFIX)
            ? previous.reviewedBy.slice(0, -CARRIED_OVER_SUFFIX.length)
            : previous.reviewedBy
        this.store.setMcpReview(serverId, toolName, fingerprint, {
            status: 'approved',
            tier: previous.tier,
            confirmInApp: previous.confirmInApp,
            reviewedAt: Date.now(),
            reviewedBy: origin + CARRIED_OVER_SUFFIX
        })
        return true
    }

    // ---------- third-party MCP review (admins) ----------

    isMcpReviewer(namespace: string): boolean {
        return this.mcpReviewers.has(namespace) || (this.portalReviewers?.has(namespace) ?? false)
    }

    /** Lets a reviewer just assigned in the Portal see the review page after a reload. */
    async refreshReviewersIfStale(): Promise<void> {
        await this.portalReviewers?.refreshIfStale()
    }

    reviewerSync(): AppBridgeMcpReviewResponse['reviewerSync'] {
        const portal = this.portalReviewers?.status()
        return {
            hubReviewers: [...this.mcpReviewers].sort(),
            portal: portal
                ? { configured: true, reviewers: portal.reviewers, lastSyncAt: portal.lastSyncAt, lastError: portal.lastError }
                : { configured: false, reviewers: [], lastSyncAt: null, lastError: null }
        }
    }

    mcpReview(): AppBridgeMcpReviewResponse {
        const servers = new Map<string, { names: Set<string>; tools: Map<string, AppBridgeMcpReviewResponse['servers'][number]['tools'][number]> }>()
        for (const version of this.store.listMcpTools()) {
            const server = servers.get(version.serverId) ?? { names: new Set<string>(), tools: new Map() }
            servers.set(version.serverId, server)
            for (const report of version.reports) server.names.add(report.serverName)
            const tool = server.tools.get(version.toolName) ?? { name: version.toolName, versions: [] }
            server.tools.set(version.toolName, tool)
            tool.versions.push({
                fingerprint: version.fingerprint,
                ...(version.title ? { title: version.title } : {}),
                description: version.description,
                inputSchema: version.inputSchema,
                status: version.review?.status ?? 'pending',
                ...(version.review?.tier ? { tier: version.review.tier } : {}),
                ...(version.review ? { confirmInApp: version.review.confirmInApp, reviewedAt: version.review.reviewedAt, reviewedBy: version.review.reviewedBy } : {}),
                carriedOver: version.review?.reviewedBy.endsWith(CARRIED_OVER_SUFFIX) ?? false,
                autoApproved: version.review?.auto === true,
                serverVersions: [...new Set(version.reports.map((report) => report.serverVersion))],
                firstSeenAt: version.firstSeenAt,
                lastSeenAt: version.lastSeenAt,
                reportedBy: [...new Set(version.reports.map((report) => report.namespace))]
            })
        }
        return {
            reviewerSync: this.reviewerSync(),
            servers: [...servers.entries()].map(([id, server]) => ({
                id,
                names: [...server.names],
                carryOverApprovals: this.store.getCarryOver(id),
                tools: [...server.tools.values()].map((tool) => ({
                    ...tool,
                    versions: tool.versions.sort((a, b) => b.lastSeenAt - a.lastSeenAt)
                }))
            }))
        }
    }

    /**
     * All-or-nothing: every listed version must be one a workstation reported, otherwise nothing
     * is applied (a stale page must not half-approve a server).
     */
    decideMcpToolsBulk(reviewer: string, bulk: AppBridgeMcpBulkReview): { ok: true; applied: number } | { ok: false; unknown: string[] } {
        const unknown = bulk.items
            .filter((item) => !this.store.hasMcpTool(bulk.serverId, item.toolName, item.fingerprint))
            .map((item) => item.toolName)
        if (unknown.length > 0) return { ok: false, unknown }
        const reviewedAt = Date.now()
        this.store.transaction(() => {
            for (const item of bulk.items) {
                this.store.setMcpReview(bulk.serverId, item.toolName, item.fingerprint, item.decision === 'approve'
                    ? { status: 'approved', tier: item.tier, confirmInApp: item.tier === 'script' ? true : item.confirmInApp, reviewedAt, reviewedBy: reviewer }
                    : { status: 'rejected', tier: null, confirmInApp: false, reviewedAt, reviewedBy: reviewer })
            }
        })
        return { ok: true, applied: bulk.items.length }
    }

    /** Turning carry-over on also applies it to versions that are already waiting. Returns how many were carried over. */
    setMcpCarryOver(reviewer: string, serverId: string, enabled: boolean): number {
        this.store.setCarryOver(serverId, enabled, reviewer)
        if (!enabled) return 0
        let carried = 0
        for (const version of this.store.listMcpTools()) {
            if (version.serverId === serverId && !version.review && this.carryOverApproval(serverId, version.toolName, version.fingerprint)) carried++
        }
        return carried
    }

    decideMcpTool(reviewer: string, decision: AppBridgeMcpReviewDecision): boolean {
        if (!this.store.hasMcpTool(decision.serverId, decision.toolName, decision.fingerprint)) {
            return false
        }
        if (decision.decision === 'reset') {
            // Back to what the hub would decide on its own: the default approval unless a reviewer
            // decided another version of this tool, in which case the version waits for review.
            this.store.transaction(() => {
                this.store.clearMcpReview(decision.serverId, decision.toolName, decision.fingerprint)
                this.applyDefaultDecision(decision.serverId, decision.toolName, decision.fingerprint)
            })
            return true
        }
        this.store.setMcpReview(decision.serverId, decision.toolName, decision.fingerprint, {
            status: decision.decision === 'approve' ? 'approved' : 'rejected',
            tier: decision.decision === 'approve' ? decision.tier : null,
            confirmInApp: decision.decision === 'approve' ? decision.confirmInApp : false,
            reviewedAt: Date.now(),
            reviewedBy: reviewer
        })
        return true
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
            connectedAt: endpoint.connectedAt,
            ...(endpoint.mcpServer ? { mcpServer: endpoint.mcpServer } : {})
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
            return { error: failure('no_endpoint', 'No desktop app is connected for this account. Ask the user to open Rhino or Revit with the AIR Bridge plugin connected.') }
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
