import { z } from 'zod'

/**
 * Desktop app bridge wire contract.
 *
 * A bridge plugin (Rhino, Revit, ...) on a user's workstation dials out to the
 * hub's `/bridge` Socket.IO namespace with a bridge token. The hub derives the
 * namespace from that token; no payload here carries a namespace.
 */

/**
 * `mcp` is a third-party MCP server on the workstation, reached through the
 * HAPI Bridge MCP proxy. Its tools are reported by the proxy and visible once each
 * exact tool text is approved: by default the hub approves it (write, no in-app
 * confirmation) unless a reviewer decided that tool; reviewers can narrow or reject.
 */
export const APP_BRIDGE_APPS = ['rhino', 'revit', 'mcp'] as const
export const AppBridgeAppSchema = z.enum(APP_BRIDGE_APPS)
export type AppBridgeApp = z.infer<typeof AppBridgeAppSchema>

/** Product name shown to users for the workstation plugins and proxy. */
export const APP_BRIDGE_PRODUCT_NAME = 'AIR Bridge'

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

/** Same identifier rules for server ids everywhere: lower-case, no spaces, safe in URLs. */
export const AppBridgeMcpServerIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/)

export const AppBridgeMcpServerSchema = z.object({
    /** Configured on the workstation, e.g. `rhinomcp`. Approvals are keyed by it. */
    id: AppBridgeMcpServerIdSchema,
    /** `serverInfo.name` / `version` from the MCP initialize result. */
    name: z.string().max(128),
    version: z.string().max(64)
})
export type AppBridgeMcpServer = z.infer<typeof AppBridgeMcpServerSchema>

/**
 * A tool exactly as the third-party MCP server listed it. Untrusted until approved.
 * The wire limits are generous so one odd tool cannot fail a whole registration;
 * the hub drops tools above the APP_BRIDGE_MAX_MCP_* limits one by one.
 */
export const AppBridgeMcpToolSchema = z.object({
    name: z.string().min(1).max(512),
    title: z.string().max(2000).optional(),
    description: z.string().max(100_000).default(''),
    inputSchema: z.record(z.string(), z.unknown())
})
export type AppBridgeMcpTool = z.infer<typeof AppBridgeMcpToolSchema>

/** Tools kept per server; extra ones are dropped. */
export const APP_BRIDGE_MAX_MCP_TOOLS = 256
export const APP_BRIDGE_MAX_MCP_TOOL_NAME = 128
export const APP_BRIDGE_MAX_MCP_TITLE = 200
export const APP_BRIDGE_MAX_MCP_DESCRIPTION = 8000
/** Upper bound on the list a proxy may send in one message. */
const APP_BRIDGE_MAX_MCP_TOOLS_WIRE = 1024
/** Serialized size cap for one tool's inputSchema. */
export const APP_BRIDGE_MAX_MCP_SCHEMA_CHARS = 32_000

/**
 * Tool tiers. `script` runs code the agent wrote (e.g. Python in Rhino): off unless the
 * namespace turned scripts on, and the user confirms every call in the app.
 */
export const AppBridgeToolTierSchema = z.enum(['read', 'write', 'script'])

/** One first-party tool as described in a signed catalog. */
export const AppBridgeCatalogToolSchema = z.object({
    name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    title: z.string().max(200),
    description: z.string().max(8000),
    tier: AppBridgeToolTierSchema,
    confirmInApp: z.boolean().optional(),
    inputSchema: z.record(z.string(), z.unknown())
})
export type AppBridgeCatalogTool = z.infer<typeof AppBridgeCatalogToolSchema>

export const APP_BRIDGE_CATALOG_FORMAT = 'air-bridge-catalog/1'

/**
 * The JSON text inside `SignedCatalog.payload`. Built and signed (Ed25519) by the plugin
 * repository's release pipeline; the hub trusts tool names, descriptions and tiers only
 * from a payload whose signature verifies against a configured public key.
 */
export const AppBridgeCatalogPayloadSchema = z.object({
    format: z.literal(APP_BRIDGE_CATALOG_FORMAT),
    app: z.enum(['rhino', 'revit']),
    catalogVersion: z.string().max(64),
    /** Modelling guidance shown to agents together with the tool list. */
    guidance: z.string().max(20_000).default(''),
    tools: z.array(AppBridgeCatalogToolSchema).max(256)
})
export type AppBridgeCatalogPayload = z.infer<typeof AppBridgeCatalogPayloadSchema>

export const AppBridgeSignedCatalogSchema = z.object({
    /** Exact bytes that were signed, as UTF-8 text. */
    payload: z.string().max(1_000_000),
    /** Base64 Ed25519 signature over the UTF-8 bytes of `payload`. */
    signature: z.string().max(200),
    /** Which configured public key to verify with. */
    keyId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)
})
export type AppBridgeSignedCatalog = z.infer<typeof AppBridgeSignedCatalogSchema>

export const AppBridgeEndpointRegisterSchema = z.object({
    app: AppBridgeAppSchema,
    appVersion: z.string().max(64),
    pluginVersion: z.string().max(64),
    /** Random id generated once per app process; keeps the endpoint id stable across reconnects. */
    instanceId: z.string().min(8).max(64),
    machineName: z.string().max(128),
    document: AppBridgeDocumentSchema.nullable(),
    /** Tool names this plugin build implements; the hub intersects with its own catalog. */
    tools: z.array(z.string().max(512)).max(1024),
    paused: z.boolean().default(false),
    /** Required for rhino and revit: the signed tool catalog this plugin build ships. */
    catalog: AppBridgeSignedCatalogSchema.optional(),
    /** Required when app is `mcp`. */
    mcpServer: AppBridgeMcpServerSchema.optional(),
    /** Required when app is `mcp`: the full tool list from `tools/list`. */
    mcpTools: z.array(AppBridgeMcpToolSchema).max(APP_BRIDGE_MAX_MCP_TOOLS_WIRE).optional()
}).superRefine((value, ctx) => {
    if (value.app === 'mcp' && (!value.mcpServer || !value.mcpTools)) {
        ctx.addIssue({ code: 'custom', path: ['mcpServer'], message: 'mcp endpoints must report mcpServer and mcpTools' })
    }
    if (value.app !== 'mcp' && !value.catalog) {
        ctx.addIssue({ code: 'custom', path: ['catalog'], message: 'rhino and revit endpoints must report a signed catalog' })
    }
    if (value.app !== 'mcp' && (value.mcpServer || value.mcpTools)) {
        ctx.addIssue({ code: 'custom', path: ['mcpServer'], message: 'only mcp endpoints report mcpServer and mcpTools' })
    }
})
export type AppBridgeEndpointRegister = z.infer<typeof AppBridgeEndpointRegisterSchema>

export const AppBridgeEndpointUpdateSchema = z.object({
    document: AppBridgeDocumentSchema.nullable().optional(),
    tools: z.array(z.string().max(512)).max(1024).optional(),
    paused: z.boolean().optional(),
    /** mcp endpoints: the server's tool list changed (`notifications/tools/list_changed`). */
    mcpTools: z.array(AppBridgeMcpToolSchema).max(APP_BRIDGE_MAX_MCP_TOOLS_WIRE).optional()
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
    'script_disabled',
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
    timeoutMs: z.number().int().positive(),
    /** The user must confirm this call in the app before it runs (hub policy, not the plugin's). */
    confirmInApp: z.boolean().default(false)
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
    connectedAt: z.number(),
    /** mcp endpoints only. */
    mcpServer: AppBridgeMcpServerSchema.optional()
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
    writeEnabled: z.boolean(),
    /** Script tools (agent-written code). Default off; every run is confirmed in the app. */
    scriptEnabled: z.boolean()
})
export type AppBridgeAppSettings = z.infer<typeof AppBridgeAppSettingsSchema>

export const AppBridgeOverviewSchema = z.object({
    tokens: z.array(AppBridgeTokenSummarySchema),
    endpoints: z.array(AppBridgeEndpointSummarySchema),
    settings: z.record(AppBridgeAppSchema, AppBridgeAppSettingsSchema),
    /** This namespace may review third-party MCP tools (hub HAPI_APP_BRIDGE_ADMINS). */
    isMcpReviewer: z.boolean()
})
export type AppBridgeOverview = z.infer<typeof AppBridgeOverviewSchema>

export const AppBridgeSettingsUpdateSchema = z.object({
    app: AppBridgeAppSchema,
    writeEnabled: z.boolean().optional(),
    scriptEnabled: z.boolean().optional()
}).refine((value) => value.writeEnabled !== undefined || value.scriptEnabled !== undefined, {
    message: 'writeEnabled or scriptEnabled is required'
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
    tier: AppBridgeToolTierSchema,
    /** False when writes (write tier) or scripts (script tier) are turned off for this app. */
    enabled: z.boolean(),
    /** The user confirms every call of this tool in the app. */
    confirmInApp: z.boolean().optional(),
    inputSchema: z.record(z.string(), z.unknown())
})
export type AppBridgeToolSummary = z.infer<typeof AppBridgeToolSummarySchema>

export const AppBridgeToolsResponseSchema = z.object({
    endpoint: AppBridgeSessionEndpointSchema,
    /** From the signed catalog; empty for third-party MCP servers. */
    guidance: z.string().default(''),
    tools: z.array(AppBridgeToolSummarySchema)
})
export type AppBridgeToolsResponse = z.infer<typeof AppBridgeToolsResponseSchema>

export const AppBridgeCallBodySchema = z.object({
    endpoint: z.string().max(64).optional(),
    // Same limit as third-party MCP tool names.
    tool: z.string().min(1).max(128),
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

// ---------- Third-party MCP tool review (hub admins only) ----------

export const AppBridgeMcpToolStatusSchema = z.enum(['pending', 'approved', 'rejected'])
export type AppBridgeMcpToolStatus = z.infer<typeof AppBridgeMcpToolStatusSchema>

/** One exact version of a tool's text. A changed description is a new fingerprint and needs a new review. */
export const AppBridgeMcpToolVersionSchema = z.object({
    fingerprint: z.string(),
    title: z.string().optional(),
    description: z.string(),
    inputSchema: z.record(z.string(), z.unknown()),
    status: AppBridgeMcpToolStatusSchema,
    tier: AppBridgeToolTierSchema.optional(),
    confirmInApp: z.boolean().optional(),
    serverVersions: z.array(z.string()),
    firstSeenAt: z.number(),
    lastSeenAt: z.number(),
    reviewedAt: z.number().optional(),
    reviewedBy: z.string().optional(),
    /** The decision was copied from an earlier approved version (server carry-over), not made for this text. */
    carriedOver: z.boolean(),
    /** Approved by the hub's default because no reviewer decided this tool; a reviewer can change it. */
    autoApproved: z.boolean(),
    /** Namespaces whose workstations reported this version (helps spot a tampered report). */
    reportedBy: z.array(z.string())
})
export type AppBridgeMcpToolVersion = z.infer<typeof AppBridgeMcpToolVersionSchema>

export const AppBridgeMcpReviewToolSchema = z.object({
    name: z.string(),
    /** Newest first. */
    versions: z.array(AppBridgeMcpToolVersionSchema)
})
export type AppBridgeMcpReviewTool = z.infer<typeof AppBridgeMcpReviewToolSchema>

export const AppBridgeMcpReviewServerSchema = z.object({
    id: z.string(),
    names: z.array(z.string()),
    /**
     * When the server changes an approved tool's text, keep the previous decision for the new
     * version instead of hiding the tool until it is reviewed again.
     */
    carryOverApprovals: z.boolean(),
    tools: z.array(AppBridgeMcpReviewToolSchema)
})
export type AppBridgeMcpReviewServer = z.infer<typeof AppBridgeMcpReviewServerSchema>

export const AppBridgeReviewerSyncSchema = z.object({
    /** From the hub's HAPI_APP_BRIDGE_ADMINS (break-glass; always honoured). */
    hubReviewers: z.array(z.string()),
    /** Reviewers assigned in AIRPortal and pulled by the hub. */
    portal: z.object({
        configured: z.boolean(),
        reviewers: z.array(z.string()),
        lastSyncAt: z.number().nullable(),
        lastError: z.string().nullable()
    })
})
export type AppBridgeReviewerSync = z.infer<typeof AppBridgeReviewerSyncSchema>

export const AppBridgeMcpReviewResponseSchema = z.object({
    reviewerSync: AppBridgeReviewerSyncSchema,
    servers: z.array(AppBridgeMcpReviewServerSchema),
    /** Only on the carry-over settings response: pending versions approved by turning carry-over on. */
    carriedOverCount: z.number().int().optional()
})
export type AppBridgeMcpReviewResponse = z.infer<typeof AppBridgeMcpReviewResponseSchema>

export const AppBridgeMcpReviewDecisionSchema = z.discriminatedUnion('decision', [
    z.object({
        decision: z.literal('approve'),
        serverId: AppBridgeMcpServerIdSchema,
        toolName: z.string().min(1).max(128),
        fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
        tier: AppBridgeToolTierSchema,
        confirmInApp: z.boolean()
    }),
    z.object({
        decision: z.enum(['reject', 'reset']),
        serverId: AppBridgeMcpServerIdSchema,
        toolName: z.string().min(1).max(128),
        fingerprint: z.string().regex(/^[0-9a-f]{64}$/)
    })
])
export type AppBridgeMcpReviewDecision = z.infer<typeof AppBridgeMcpReviewDecisionSchema>

/** Approve or reject many tool versions of one server in one atomic step. */
export const AppBridgeMcpBulkReviewSchema = z.object({
    serverId: AppBridgeMcpServerIdSchema,
    items: z.array(z.discriminatedUnion('decision', [
        z.object({
            decision: z.literal('approve'),
            toolName: z.string().min(1).max(128),
            fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
            tier: AppBridgeToolTierSchema,
            confirmInApp: z.boolean()
        }),
        z.object({
            decision: z.literal('reject'),
            toolName: z.string().min(1).max(128),
            fingerprint: z.string().regex(/^[0-9a-f]{64}$/)
        })
    ])).min(1).max(512)
})
export type AppBridgeMcpBulkReview = z.infer<typeof AppBridgeMcpBulkReviewSchema>

export const AppBridgeMcpServerSettingsUpdateSchema = z.object({
    serverId: AppBridgeMcpServerIdSchema,
    carryOverApprovals: z.boolean()
})
export type AppBridgeMcpServerSettingsUpdate = z.infer<typeof AppBridgeMcpServerSettingsUpdateSchema>

// ---------- Plug-in updates (signed manifest, verified by hub AND plug-in) ----------

export const APP_BRIDGE_UPDATES_FORMAT = 'air-bridge-updates/1'

/** Components that update themselves from the manifest. */
export const APP_BRIDGE_UPDATE_COMPONENTS = ['rhino', 'revit', 'mcp-proxy'] as const
export type AppBridgeUpdateComponent = typeof APP_BRIDGE_UPDATE_COMPONENTS[number]

/** Plain dotted numeric versions, e.g. 0.4.1 (no tags: they would make ordering ambiguous). */
export const AppBridgeVersionSchema = z.string().regex(/^\d{1,5}(\.\d{1,5}){1,3}$/)

export const AppBridgeUpdatePackageSchema = z.object({
    /** File name inside `source`; never a path. */
    file: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    size: z.number().int().positive()
})

export const AppBridgeUpdateEntrySchema = z.object({
    latest: AppBridgeVersionSchema,
    /** Older builds are refused by the hub and must update before they can connect. */
    minimum: AppBridgeVersionSchema,
    package: AppBridgeUpdatePackageSchema,
    notes: z.string().max(2000).default('')
})
export type AppBridgeUpdateEntry = z.infer<typeof AppBridgeUpdateEntrySchema>

/**
 * The JSON text inside `AppBridgeSignedUpdates.payload`, signed on the release host with the
 * same Ed25519 key as the tool catalogs. `source` (a UNC folder such as \\server\share\AIRBridge)
 * is part of the signed text so a hub cannot redirect plug-ins to another location.
 */
export const AppBridgeUpdatesPayloadSchema = z.object({
    format: z.literal(APP_BRIDGE_UPDATES_FORMAT),
    issuedAt: z.number().int(),
    source: z.string().min(3).max(400),
    apps: z.object({
        rhino: AppBridgeUpdateEntrySchema.optional(),
        revit: AppBridgeUpdateEntrySchema.optional(),
        'mcp-proxy': AppBridgeUpdateEntrySchema.optional()
    })
})
export type AppBridgeUpdatesPayload = z.infer<typeof AppBridgeUpdatesPayloadSchema>

/** Same envelope as the signed catalog. */
export const AppBridgeSignedUpdatesSchema = AppBridgeSignedCatalogSchema
export type AppBridgeSignedUpdates = AppBridgeSignedCatalog

/** Which component a registering endpoint is. */
export function appBridgeUpdateComponent(app: AppBridgeApp): AppBridgeUpdateComponent {
    return app === 'mcp' ? 'mcp-proxy' : app
}

/** Numeric comparison of dotted versions; missing parts count as 0. Unparsable parts count as 0. */
export function compareAppBridgeVersions(a: string, b: string): number {
    const pa = a.split(/[.+-]/).map((part) => Number.parseInt(part, 10) || 0)
    const pb = b.split(/[.+-]/).map((part) => Number.parseInt(part, 10) || 0)
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
        if (diff !== 0) return diff < 0 ? -1 : 1
    }
    return 0
}

/**
 * Ack of `endpoint:register`. `updates` is the current signed manifest (if the hub has one);
 * plug-ins verify it themselves. `code: 'update_required'` means this build is below `minimum`.
 * The hub also emits `bridge:updates` with the signed manifest when it changes.
 */
export type AppBridgeRegisterAck = {
    ok: boolean
    endpointId?: string
    error?: string
    code?: 'update_required'
    updates?: AppBridgeSignedUpdates
}
