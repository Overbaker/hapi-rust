import { suggestMcpToolTier, type AppBridgeTierSuggestion } from '@hapi/protocol/appBridge'
import type {
    AppBridgeMcpBulkReview,
    AppBridgeMcpReviewResponse,
    AppBridgeMcpReviewServer,
    AppBridgeMcpReviewTool,
    AppBridgeMcpToolVersion
} from '@hapi/protocol/appBridge'

export type McpReviewFilter = 'pending' | 'all'

export type McpVersionStatusKind = 'pending' | 'approvedRead' | 'approvedWrite' | 'approvedWriteConfirm' | 'approvedScript' | 'rejected'

export function getMcpVersionStatusKind(version: Pick<AppBridgeMcpToolVersion, 'status' | 'tier' | 'confirmInApp'>): McpVersionStatusKind {
    if (version.status === 'pending') return 'pending'
    if (version.status === 'rejected') return 'rejected'
    // Script tools always need confirmation in the app, whatever confirmInApp says.
    if (version.tier === 'script') return 'approvedScript'
    if (version.tier !== 'write') return 'approvedRead'
    return version.confirmInApp ? 'approvedWriteConfirm' : 'approvedWrite'
}

/** Number of tool versions across all servers that still wait for a decision. */
export function countPendingMcpVersions(review: AppBridgeMcpReviewResponse | null | undefined): number {
    if (!review) return 0
    let count = 0
    for (const server of review.servers) {
        for (const tool of server.tools) {
            for (const version of tool.versions) {
                if (version.status === 'pending') count += 1
            }
        }
    }
    return count
}

/**
 * The newest version is waiting for review while an older text of the same
 * tool was approved: the server changed the tool, and agents cannot see it
 * until the new text is approved.
 */
export function hasChangedPendingVersion(tool: AppBridgeMcpReviewTool): boolean {
    const [newest, ...older] = tool.versions
    return newest?.status === 'pending' && older.some((version) => version.status === 'approved')
}

// Matched at the start of a word (snake_case, kebab-case and camelCase split),
// so "description" or "retrieval" do not trip it while "run_script" does.
const CODE_EXECUTION_PATTERN = /(?:^|[^a-z])(?:execute|exec|run_command|script|eval|python|csharp|shell)/i

function splitCamelCase(text: string): string {
    return text.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
}

/** Visual hint only: the tool looks like it runs arbitrary code. */
export function looksLikeCodeExecution(tool: AppBridgeMcpReviewTool): boolean {
    const texts = [tool.name, ...tool.versions.flatMap((version) => [version.title ?? '', version.description])]
    return texts.some((text) => CODE_EXECUTION_PATTERN.test(splitCamelCase(text)))
}

/** Servers and tools to show; the pending filter keeps tools with at least one pending version. */
export function filterMcpReviewServers(
    servers: readonly AppBridgeMcpReviewServer[],
    filter: McpReviewFilter
): AppBridgeMcpReviewServer[] {
    if (filter === 'all') return servers.filter((server) => server.tools.length > 0)
    return servers
        .map((server) => ({
            ...server,
            tools: server.tools.filter((tool) => tool.versions.some((version) => version.status === 'pending'))
        }))
        .filter((server) => server.tools.length > 0)
}

/** Pretty JSON for display; never throws on odd input. */
export function formatMcpInputSchema(schema: unknown): string {
    try {
        return JSON.stringify(schema, null, 2) ?? ''
    } catch {
        return String(schema)
    }
}

/** One choice in the "review all" panel of a server. */
export type McpBulkChoice = 'read' | 'write' | 'writeConfirm' | 'script' | 'reject'

export const MCP_BULK_CHOICES: readonly McpBulkChoice[] = ['read', 'write', 'writeConfirm', 'script', 'reject']

export type McpBulkRow = {
    toolName: string
    version: AppBridgeMcpToolVersion
    suggestion: AppBridgeTierSuggestion
    suggested: McpBulkChoice
}

export function mcpSuggestionToChoice(suggestion: AppBridgeTierSuggestion): McpBulkChoice {
    if (suggestion.decision === 'reject') return 'reject'
    if (suggestion.tier === 'script') return 'script'
    if (suggestion.tier === 'write') return suggestion.confirmInApp ? 'writeConfirm' : 'write'
    return 'read'
}

/** No reviewer decided this version: it waits for review or carries the hub's default approval. */
export function isMcpVersionUndecided(version: Pick<AppBridgeMcpToolVersion, 'status' | 'autoApproved'> | undefined): boolean {
    return version?.status === 'pending' || version?.autoApproved === true
}

/** Tools whose newest version no reviewer decided yet, with the suggested decision for each. */
export function buildMcpBulkRows(server: AppBridgeMcpReviewServer): McpBulkRow[] {
    const rows: McpBulkRow[] = []
    for (const tool of server.tools) {
        const newest = tool.versions[0]
        if (!newest || !isMcpVersionUndecided(newest)) continue
        const suggestion = suggestMcpToolTier({ name: tool.name, description: newest.description, inputSchema: newest.inputSchema })
        rows.push({ toolName: tool.name, version: newest, suggestion, suggested: mcpSuggestionToChoice(suggestion) })
    }
    return rows
}

export function mcpBulkRowKey(row: Pick<McpBulkRow, 'toolName' | 'version'>): string {
    return `${row.toolName}\u0000${row.version.fingerprint}`
}

export function buildMcpBulkReview(
    serverId: string,
    rows: ReadonlyArray<{ toolName: string; fingerprint: string; choice: McpBulkChoice }>
): AppBridgeMcpBulkReview {
    return {
        serverId,
        items: rows.map(({ toolName, fingerprint, choice }) => {
            switch (choice) {
                case 'reject': return { decision: 'reject', toolName, fingerprint }
                case 'read': return { decision: 'approve', toolName, fingerprint, tier: 'read', confirmInApp: false }
                case 'write': return { decision: 'approve', toolName, fingerprint, tier: 'write', confirmInApp: false }
                case 'writeConfirm': return { decision: 'approve', toolName, fingerprint, tier: 'write', confirmInApp: true }
                case 'script': return { decision: 'approve', toolName, fingerprint, tier: 'script', confirmInApp: true }
            }
        })
    }
}

export function countMcpBulkChoices(choices: Iterable<McpBulkChoice>): Record<McpBulkChoice, number> {
    const counts: Record<McpBulkChoice, number> = { read: 0, write: 0, writeConfirm: 0, script: 0, reject: 0 }
    for (const choice of choices) counts[choice] += 1
    return counts
}

/** First non-empty line of an untrusted description, for a compact plain-text preview. */
export function firstDescriptionLine(description: string): string {
    return description.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
}

/** The hub copied this decision from an earlier version because the server keeps approvals on updates. */
export function isMcpVersionCarriedOver(version: Pick<AppBridgeMcpToolVersion, 'carriedOver'>): boolean {
    return version.carriedOver === true
}

/** Tool names from a 404 bulk response (`{ error, unknown: string[] }`); empty when the body is unusable. */
export function parseMcpBulkUnknown(body: string | undefined): string[] {
    if (!body) return []
    try {
        const parsed: unknown = JSON.parse(body)
        if (!parsed || typeof parsed !== 'object') return []
        const unknown = (parsed as { unknown?: unknown }).unknown
        return Array.isArray(unknown) ? unknown.filter((name): name is string => typeof name === 'string') : []
    } catch {
        return []
    }
}
