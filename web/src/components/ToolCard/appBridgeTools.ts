import { isObject } from '@hapi/protocol'
import { APP_BRIDGE_APP_LABELS, type AppBridgeApp } from '@hapi/protocol/appBridge'
import { getInputStringAny } from '@/lib/toolInputUtils'

export const HAPI_APP_BRIDGE_TOOL_NAMES = ['app_list', 'app_tools', 'app_call'] as const
export type HapiAppBridgeToolName = typeof HAPI_APP_BRIDGE_TOOL_NAMES[number]

/**
 * Desktop app bridge tools of the built-in hapi MCP server, under every
 * flavor's naming of that server (same variants as `parsePeerToolName`).
 */
export function parseAppBridgeToolName(toolName: string): HapiAppBridgeToolName | null {
    const normalized = toolName.trim()
    for (const candidate of HAPI_APP_BRIDGE_TOOL_NAMES) {
        if (
            normalized === candidate
            || normalized === `mcp__hapi__${candidate}`
            || normalized === `functions.hapi__${candidate}`
            || normalized === `hapi__${candidate}`
            || normalized === `hapi_${candidate}`
        ) {
            return candidate
        }
    }
    return null
}

/** `create_box` -> `Create box`. */
export function humanizeAppToolName(tool: string): string {
    const words = tool.trim().split(/[_\s-]+/).filter(Boolean).join(' ')
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : ''
}

function isAppBridgeApp(value: unknown): value is AppBridgeApp {
    return typeof value === 'string' && Object.hasOwn(APP_BRIDGE_APP_LABELS, value)
}

type EndpointLike = { app: AppBridgeApp; documentName: string | null }

function readTrimmedString(value: unknown, key: string): string {
    const field = isObject(value) ? value[key] : undefined
    return typeof field === 'string' ? field.trim() : ''
}

function readEndpoint(value: unknown): EndpointLike | null {
    if (!isObject(value) || !isAppBridgeApp(value.app)) return null
    // Third-party MCP servers have no document; name the server instead.
    const subject = value.app === 'mcp'
        ? readTrimmedString(value.mcpServer, 'name') || readTrimmedString(value.mcpServer, 'id')
        : readTrimmedString(value.document, 'name')
    return { app: value.app, documentName: subject || null }
}

/**
 * The endpoint a call was routed to, when the tool result carries the hub's
 * `AppBridgeCallResponse` / `AppBridgeToolsResponse` (as an object or as JSON
 * text inside MCP content). Best effort: null for any other result shape.
 */
function findResultEndpoint(result: unknown, depth: number = 0): EndpointLike | null {
    if (depth > 4 || result === null || result === undefined) return null
    if (typeof result === 'string') {
        const trimmed = result.trim()
        if (!trimmed.startsWith('{') || !trimmed.includes('"endpoint"')) return null
        try {
            return findResultEndpoint(JSON.parse(trimmed), depth + 1)
        } catch {
            return null
        }
    }
    if (Array.isArray(result)) {
        for (const item of result) {
            const found = findResultEndpoint(item, depth + 1)
            if (found) return found
        }
        return null
    }
    if (!isObject(result)) return null
    const direct = readEndpoint(result.endpoint)
    if (direct) return direct
    for (const key of ['structuredContent', 'content', 'text', 'result', 'output'] as const) {
        const found = findResultEndpoint(result[key], depth + 1)
        if (found) return found
    }
    return null
}

export function getAppCallToolName(input: unknown): string | null {
    return getInputStringAny(input, ['tool'])
}

/**
 * "Rhino · tower.3dm" once the result names the endpoint; before that (or for
 * other result shapes) the endpoint id the agent asked for, if any.
 */
export function getAppBridgeEndpointLabel(input: unknown, result: unknown): string | null {
    const endpoint = findResultEndpoint(result)
    if (endpoint) {
        const app = APP_BRIDGE_APP_LABELS[endpoint.app]
        return endpoint.documentName ? `${app} · ${endpoint.documentName}` : app
    }
    return getInputStringAny(input, ['endpoint'])
}
