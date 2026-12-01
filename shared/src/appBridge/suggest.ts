import type { AppBridgeToolTier } from './catalog'

/**
 * A reviewer's starting point when approving a whole third-party server at once.
 * Only a suggestion shown in the UI: the hub never applies it on its own.
 */
/** Stable reason codes; the web app translates them. `reason` is the English text for logs/tests. */
export type AppBridgeSuggestionCode =
    | 'runs_code' | 'file_path' | 'writes_files_to_path' | 'writes_files' | 'destructive' | 'read_only' | 'may_change'

export type AppBridgeTierSuggestion =
    | { decision: 'approve'; tier: AppBridgeToolTier; confirmInApp: boolean; code: AppBridgeSuggestionCode; reason: string }
    | { decision: 'reject'; code: AppBridgeSuggestionCode; reason: string }

const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)

const SCRIPT = ['execute', 'exec', 'eval', 'script', 'python', 'csharp', 'shell', 'powershell', 'cmd', 'bash']
const FILESYSTEM = ['path', 'filepath', 'file', 'directory', 'directorypath', 'folder', 'url', 'uri']
const DESTRUCTIVE = ['delete', 'remove', 'clear', 'purge', 'close', 'kill', 'drop', 'reset', 'destroy', 'spawn', 'launch', 'quit']
const READ = ['get', 'list', 'find', 'search', 'query', 'describe', 'read', 'inspect', 'show', 'view', 'zoom', 'select', 'selection', 'context', 'info', 'status', 'capture', 'image', 'screenshot', 'preview', 'ask', 'review', 'open']

/** Schema property names, one level deep, lower-cased. */
function propertyNames(inputSchema: Record<string, unknown>): string[] {
    const properties = inputSchema.properties
    return properties && typeof properties === 'object' ? Object.keys(properties).map((key) => key.toLowerCase()) : []
}

export function suggestMcpToolTier(tool: { name: string; description: string; inputSchema: Record<string, unknown> }): AppBridgeTierSuggestion {
    // Ignore namespace-like prefixes such as `g1_`, `gh_`, `rhino_` when looking at the verb.
    const name = words(tool.name)
    const verbs = name.filter((w, i) => !(i < name.length - 1 && /^(g\d+|gh\d*|rh|rhino|revit|autodesk|mcp)$/.test(w)))
    const first = verbs[0] ?? ''
    const props = propertyNames(tool.inputSchema)

    if (name.some((w) => SCRIPT.includes(w)) || (name.includes('run') && name.includes('command'))) {
        return { decision: 'approve', tier: 'script', confirmInApp: true, code: 'runs_code', reason: 'runs code or commands' }
    }
    // Tools that write or read arbitrary files by path.
    if (props.some((p) => FILESYSTEM.some((f) => p === f || p.endsWith(f))) && !READ.includes(first)) {
        return { decision: 'reject', code: 'file_path', reason: 'takes a file path, URL or folder' }
    }
    if (['save', 'export', 'write', 'upload', 'download'].includes(first)) {
        return props.some((p) => FILESYSTEM.some((f) => p.endsWith(f)))
            ? { decision: 'reject', code: 'writes_files_to_path', reason: 'writes files to a path it is given' }
            : { decision: 'approve', tier: 'write', confirmInApp: true, code: 'writes_files', reason: 'writes files' }
    }
    if (name.some((w) => DESTRUCTIVE.includes(w))) {
        return { decision: 'approve', tier: 'write', confirmInApp: true, code: 'destructive', reason: 'destructive or starts/stops processes' }
    }
    if (READ.includes(first) || first === 'set' && name.some((w) => ['camera', 'view', 'selection'].includes(w))) {
        return { decision: 'approve', tier: 'read', confirmInApp: false, code: 'read_only', reason: 'queries or only changes the view/selection' }
    }
    return { decision: 'approve', tier: 'write', confirmInApp: false, code: 'may_change', reason: 'may change the model' }
}
