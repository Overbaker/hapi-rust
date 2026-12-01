import { describe, expect, it } from 'vitest'
import { getToolPresentation } from '@/components/ToolCard/knownTools'
import { getAppBridgeEndpointLabel, humanizeAppToolName, parseAppBridgeToolName } from './appBridgeTools'

const base = { childrenCount: 0, description: null, metadata: null, result: null }

describe('parseAppBridgeToolName', () => {
    it.each([
        'app_call',
        'mcp__hapi__app_call',
        'functions.hapi__app_call',
        'hapi__app_call',
        'hapi_app_call',
    ])('recognises %s', (name) => {
        expect(parseAppBridgeToolName(name)).toBe('app_call')
    })

    it('ignores other servers and tools', () => {
        expect(parseAppBridgeToolName('mcp__other__app_call')).toBeNull()
        expect(parseAppBridgeToolName('mcp__hapi__change_title')).toBeNull()
        expect(parseAppBridgeToolName('app_call_extra')).toBeNull()
    })
})

describe('humanizeAppToolName', () => {
    it('turns a snake_case tool into a sentence-case title', () => {
        expect(humanizeAppToolName('create_box')).toBe('Create box')
        expect(humanizeAppToolName('get_document_info')).toBe('Get document info')
        expect(humanizeAppToolName('  ')).toBe('')
    })
})

describe('getAppBridgeEndpointLabel', () => {
    const response = { ok: true, endpoint: { id: 'ep-1', app: 'rhino', document: { id: 'd', name: 'tower.3dm' } } }

    it('reads the routed endpoint from a hub call response in any result envelope', () => {
        expect(getAppBridgeEndpointLabel({}, response)).toBe('Rhino · tower.3dm')
        expect(getAppBridgeEndpointLabel({}, { structuredContent: response })).toBe('Rhino · tower.3dm')
        expect(getAppBridgeEndpointLabel({}, [{ type: 'text', text: JSON.stringify(response) }])).toBe('Rhino · tower.3dm')
        expect(getAppBridgeEndpointLabel({}, { content: [{ type: 'text', text: JSON.stringify(response) }] })).toBe('Rhino · tower.3dm')
    })

    it('shows only the app when no document is open', () => {
        expect(getAppBridgeEndpointLabel({}, { endpoint: { app: 'revit', document: null } })).toBe('Revit')
    })

    it('names the third-party MCP server instead of a document', () => {
        const mcp = { app: 'mcp', document: null, mcpServer: { id: 'rhinomcp', name: 'RhinoMCP', version: '0.3.1' } }
        expect(getAppBridgeEndpointLabel({}, { endpoint: mcp })).toBe('MCP · RhinoMCP')
        expect(getAppBridgeEndpointLabel({}, { endpoint: { ...mcp, mcpServer: { ...mcp.mcpServer, name: ' ' } } })).toBe('MCP · rhinomcp')
        expect(getAppBridgeEndpointLabel({}, { endpoint: { app: 'mcp', document: null } })).toBe('MCP')
    })

    it('falls back to the requested endpoint id', () => {
        expect(getAppBridgeEndpointLabel({ endpoint: 'ep-1' }, null)).toBe('ep-1')
        expect(getAppBridgeEndpointLabel({ endpoint: 'ep-1' }, [{ type: 'text', text: 'Created 1 object' }])).toBe('ep-1')
        expect(getAppBridgeEndpointLabel({}, 'not json {')).toBeNull()
    })
})

describe('getToolPresentation — HAPI app bridge tools', () => {
    it('titles app_call after the called tool with the endpoint as subtitle', () => {
        const pending = getToolPresentation({
            ...base,
            toolName: 'mcp__hapi__app_call',
            input: { endpoint: 'ep-1', tool: 'create_box', arguments: { width: 2 } },
        })
        expect(pending.title).toBe('Create box')
        expect(pending.subtitle).toBe('ep-1')
        expect(pending.minimal).toBe(true)

        const done = getToolPresentation({
            ...base,
            toolName: 'functions.hapi__app_call',
            input: { tool: 'create_box' },
            result: [{ type: 'text', text: JSON.stringify({ ok: true, endpoint: { app: 'rhino', document: { id: 'd', name: 'tower.3dm' } } }) }],
        })
        expect(done.title).toBe('Create box')
        expect(done.subtitle).toBe('Rhino · tower.3dm')
    })

    it('does not fall through to the generic "MCP: Hapi ..." title', () => {
        expect(getToolPresentation({ ...base, toolName: 'mcp__hapi__app_list', input: {} }).title).toBe('List desktop apps')
        expect(getToolPresentation({ ...base, toolName: 'mcp__hapi__app_tools', input: { endpoint: 'ep-1' } })).toMatchObject({
            title: 'List app tools',
            subtitle: 'ep-1',
        })
        expect(getToolPresentation({ ...base, toolName: 'mcp__hapi__app_call', input: {} }).title).toBe('Call app tool')
    })

    it('translates the fixed titles when a translator is supplied', () => {
        const t = (key: string) => `t:${key}`
        expect(getToolPresentation({ ...base, toolName: 'hapi__app_list', input: {} }, t).title).toBe('t:tool.appBridge.app_list')
        // The called tool name is data, not a UI string.
        expect(getToolPresentation({ ...base, toolName: 'hapi__app_call', input: { tool: 'create_box' } }, t).title).toBe('Create box')
    })
})
