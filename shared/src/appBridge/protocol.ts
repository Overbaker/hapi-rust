import { z } from 'zod'

/**
 * Desktop app bridge wire contract.
 *
 * A bridge plugin (Rhino, Revit, ...) on a user's workstation dials out to the
 * hub's `/bridge` Socket.IO namespace with a bridge token. The hub derives the
 * namespace from that token; no payload here carries a namespace.
 */

export const APP_BRIDGE_APPS = ['rhino', 'revit'] as const
export const AppBridgeAppSchema = z.enum(APP_BRIDGE_APPS)
export type AppBridgeApp = z.infer<typeof AppBridgeAppSchema>

export const APP_BRIDGE_TOKEN_PREFIX = 'hapi_br_'
export const APP_BRIDGE_SOCKET_NAMESPACE = '/bridge'

export const APP_BRIDGE_DEFAULT_CALL_TIMEOUT_MS = 120_000
export const APP_BRIDGE_MAX_CALL_TIMEOUT_MS = 600_000
export const APP_BRIDGE_PAIRING_TTL_MS = 5 * 60_000

export const AppBridgeDocumentSchema = z.object({
    /** Stable for the lifetime of the open document in this app instance. */
    id: z.string().min(1).max(200),
    name: z.string().max(260),
    path: z.string().max(1024).optional()
})
export type AppBridgeDocument = z.infer<typeof AppBridgeDocumentSchema>

export const AppBridgeEndpointRegisterSchema = z.object({
    app: AppBridgeAppSchema,
    appVersion: z.string().max(64),
    pluginVersion: z.string().max(64),
    /** Random id generated once per app process; keeps the endpoint id stable across reconnects. */
    instanceId: z.string().min(8).max(64),
    machineName: z.string().max(128),
    document: AppBridgeDocumentSchema.nullable(),
    /** Tool names this plugin build implements; the hub intersects with its own catalog. */
    tools: z.array(z.string().max(64)).max(256),
    paused: z.boolean().default(false)
})
export type AppBridgeEndpointRegister = z.infer<typeof AppBridgeEndpointRegisterSchema>

export const AppBridgeEndpointUpdateSchema = z.object({
    document: AppBridgeDocumentSchema.nullable().optional(),
    tools: z.array(z.string().max(64)).max(256).optional(),
    paused: z.boolean().optional()
})
export type AppBridgeEndpointUpdate = z.infer<typeof AppBridgeEndpointUpdateSchema>

export const AppBridgeContentSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string() }),
    z.object({ type: z.literal('image'), mimeType: z.string().max(64), data: z.string() })
])
export type AppBridgeContent = z.infer<typeof AppBridgeContentSchema>

export const APP_BRIDGE_ERROR_CODES = [
    'no_endpoint',
    'ambiguous_endpoint',
    'endpoint_offline',
    'unknown_tool',
    'write_disabled',
    'paused',
    'denied',
    'waiting_user',
    'invalid_arguments',
    'tool_error',
    'timeout',
    'cancelled',
    'internal'
] as const
export const AppBridgeErrorCodeSchema = z.enum(APP_BRIDGE_ERROR_CODES)
export type AppBridgeErrorCode = z.infer<typeof AppBridgeErrorCodeSchema>

export const AppBridgeErrorSchema = z.object({
    code: AppBridgeErrorCodeSchema,
    message: z.string().max(4000)
})
export type AppBridgeError = z.infer<typeof AppBridgeErrorSchema>

/** hub -> plugin (`call:request`, answered through the Socket.IO ack). */
export const AppBridgeCallRequestSchema = z.object({
    callId: z.string(),
    sessionId: z.string(),
    sessionTitle: z.string(),
    tool: z.string(),
    arguments: z.record(z.string(), z.unknown()),
    timeoutMs: z.number().int().positive()
})
export type AppBridgeCallRequest = z.infer<typeof AppBridgeCallRequestSchema>

/** plugin -> hub (ack payload of `call:request`). */
export const AppBridgeCallResultSchema = z.object({
    ok: z.boolean(),
    content: z.array(AppBridgeContentSchema).max(32).optional(),
    error: AppBridgeErrorSchema.optional()
})
export type AppBridgeCallResult = z.infer<typeof AppBridgeCallResultSchema>

/** What sessions and the web app see for one running app window. */
export const AppBridgeEndpointSummarySchema = z.object({
    id: z.string(),
    app: AppBridgeAppSchema,
    appVersion: z.string(),
    pluginVersion: z.string(),
    machineName: z.string(),
    /** Label the user gave this workstation when pairing. */
    label: z.string(),
    document: AppBridgeDocumentSchema.nullable(),
    paused: z.boolean(),
    toolCount: z.number().int(),
    connectedAt: z.number()
})
export type AppBridgeEndpointSummary = z.infer<typeof AppBridgeEndpointSummarySchema>

// ---------- Pairing (plugin side, unauthenticated, rate limited) ----------

export const AppBridgePairStartRequestSchema = z.object({
    app: AppBridgeAppSchema,
    machineName: z.string().max(128)
})
export type AppBridgePairStartRequest = z.infer<typeof AppBridgePairStartRequestSchema>

export const AppBridgePairStartResponseSchema = z.object({
    pairingId: z.string(),
    /** Six digits shown in the plugin panel and typed into the web app. */
    code: z.string(),
    /** Held only by the plugin; required to claim the token. */
    claimSecret: z.string(),
    expiresAt: z.number()
})
export type AppBridgePairStartResponse = z.infer<typeof AppBridgePairStartResponseSchema>

export const AppBridgePairClaimRequestSchema = z.object({
    pairingId: z.string(),
    claimSecret: z.string(),
    /** Set after the user confirmed the account shown in the plugin panel. */
    confirm: z.boolean().optional()
})
export type AppBridgePairClaimRequest = z.infer<typeof AppBridgePairClaimRequestSchema>

export const AppBridgePairClaimResponseSchema = z.discriminatedUnion('status', [
    z.object({ status: z.literal('pending') }),
    z.object({ status: z.literal('awaiting_confirmation'), account: z.string(), label: z.string() }),
    z.object({ status: z.literal('paired'), token: z.string(), account: z.string(), label: z.string() })
])
export type AppBridgePairClaimResponse = z.infer<typeof AppBridgePairClaimResponseSchema>

// ---------- Web app ----------

export const AppBridgePairConfirmRequestSchema = z.object({
    code: z.string().regex(/^\d{6}$/),
    label: z.string().trim().min(1).max(80)
})
export type AppBridgePairConfirmRequest = z.infer<typeof AppBridgePairConfirmRequestSchema>

export const AppBridgeTokenSummarySchema = z.object({
    id: z.string(),
    label: z.string(),
    createdAt: z.number(),
    lastSeenAt: z.number().nullable()
})
export type AppBridgeTokenSummary = z.infer<typeof AppBridgeTokenSummarySchema>

export const AppBridgeAppSettingsSchema = z.object({
    writeEnabled: z.boolean()
})
export type AppBridgeAppSettings = z.infer<typeof AppBridgeAppSettingsSchema>

export const AppBridgeOverviewSchema = z.object({
    tokens: z.array(AppBridgeTokenSummarySchema),
    endpoints: z.array(AppBridgeEndpointSummarySchema),
    settings: z.record(AppBridgeAppSchema, AppBridgeAppSettingsSchema)
})
export type AppBridgeOverview = z.infer<typeof AppBridgeOverviewSchema>

export const AppBridgeSettingsUpdateSchema = z.object({
    app: AppBridgeAppSchema,
    writeEnabled: z.boolean()
})
export type AppBridgeSettingsUpdate = z.infer<typeof AppBridgeSettingsUpdateSchema>

export const AppBridgeTargetsSchema = z.object({
    endpointIds: z.array(z.string().max(64)).max(16)
})
export type AppBridgeTargets = z.infer<typeof AppBridgeTargetsSchema>

export const AppBridgeSessionTargetsResponseSchema = z.object({
    endpointIds: z.array(z.string()),
    endpoints: z.array(AppBridgeEndpointSummarySchema)
})
export type AppBridgeSessionTargetsResponse = z.infer<typeof AppBridgeSessionTargetsResponseSchema>

// ---------- Session side (hapi MCP -> hub `/cli`) ----------

export const AppBridgeSessionEndpointSchema = AppBridgeEndpointSummarySchema.extend({
    /** True when this endpoint is one of the session's selected targets. */
    target: z.boolean()
})
export type AppBridgeSessionEndpoint = z.infer<typeof AppBridgeSessionEndpointSchema>

export const AppBridgeListResponseSchema = z.object({
    endpoints: z.array(AppBridgeSessionEndpointSchema)
})
export type AppBridgeListResponse = z.infer<typeof AppBridgeListResponseSchema>

export const AppBridgeToolSummarySchema = z.object({
    name: z.string(),
    title: z.string(),
    description: z.string(),
    tier: z.enum(['read', 'write']),
    /** False when the tool is a write tool and writes are disabled for this app. */
    enabled: z.boolean(),
    inputSchema: z.record(z.string(), z.unknown())
})
export type AppBridgeToolSummary = z.infer<typeof AppBridgeToolSummarySchema>

export const AppBridgeToolsResponseSchema = z.object({
    endpoint: AppBridgeSessionEndpointSchema,
    tools: z.array(AppBridgeToolSummarySchema)
})
export type AppBridgeToolsResponse = z.infer<typeof AppBridgeToolsResponseSchema>

export const AppBridgeCallBodySchema = z.object({
    endpoint: z.string().max(64).optional(),
    tool: z.string().min(1).max(64),
    arguments: z.record(z.string(), z.unknown()).optional(),
    timeoutMs: z.number().int().positive().max(APP_BRIDGE_MAX_CALL_TIMEOUT_MS).optional()
})
export type AppBridgeCallBody = z.infer<typeof AppBridgeCallBodySchema>

export const AppBridgeCallResponseSchema = z.object({
    ok: z.boolean(),
    /** Endpoint the call was routed to, when one was resolved. */
    endpoint: AppBridgeEndpointSummarySchema.optional(),
    content: z.array(AppBridgeContentSchema).optional(),
    error: AppBridgeErrorSchema.optional(),
    /** Present on `ambiguous_endpoint` / `no_endpoint` so the agent can pick. */
    candidates: z.array(AppBridgeEndpointSummarySchema).optional()
})
export type AppBridgeCallResponse = z.infer<typeof AppBridgeCallResponseSchema>
