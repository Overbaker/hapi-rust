import type {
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
