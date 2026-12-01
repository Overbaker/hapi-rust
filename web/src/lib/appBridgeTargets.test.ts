import { describe, expect, it } from 'vitest'
import type { AppBridgeEndpointSummary } from '@hapi/protocol/appBridge'
import {
    formatAppEndpointLabel,
    nextAppTargetSelection,
    shouldShowAppTargetSelector,
    summarizeAppTargets
} from './appBridgeTargets'

function endpoint(id: string, overrides: Partial<AppBridgeEndpointSummary> = {}): AppBridgeEndpointSummary {
    return {
        id,
        app: 'rhino',
        appVersion: '8',
        pluginVersion: '0.1.0',
        machineName: 'WS-042',
        label: 'Office desktop',
        document: { id: `doc-${id}`, name: `${id}.3dm` },
        paused: false,
        toolCount: 3,
        connectedAt: 1,
        ...overrides,
    }
}

describe('nextAppTargetSelection', () => {
    it('replaces the selection in single-select mode', () => {
        expect(nextAppTargetSelection([], 'a', false)).toEqual(['a'])
        expect(nextAppTargetSelection(['a'], 'b', false)).toEqual(['b'])
        expect(nextAppTargetSelection(['a', 'b'], 'b', false)).toEqual(['b'])
    })

    it('clears back to automatic when the only selected endpoint is picked again', () => {
        expect(nextAppTargetSelection(['a'], 'a', false)).toEqual([])
    })

    it('toggles membership in multi-select mode, keeping the order of addition', () => {
        expect(nextAppTargetSelection(['a'], 'b', true)).toEqual(['a', 'b'])
        expect(nextAppTargetSelection(['a', 'b'], 'a', true)).toEqual(['b'])
        expect(nextAppTargetSelection(['a'], 'a', true)).toEqual([])
    })

    it('does not mutate the current selection', () => {
        const current = ['a']
        nextAppTargetSelection(current, 'b', true)
        expect(current).toEqual(['a'])
    })
})

describe('summarizeAppTargets', () => {
    const endpoints = [endpoint('a'), endpoint('b')]

    it('is automatic when nothing is selected', () => {
        expect(summarizeAppTargets([], endpoints)).toEqual({ kind: 'automatic' })
    })

    it('names the first connected target and counts the rest', () => {
        expect(summarizeAppTargets(['b'], endpoints)).toEqual({ kind: 'selected', primary: endpoints[1], extraCount: 0 })
        expect(summarizeAppTargets(['gone', 'b', 'a'], endpoints)).toEqual({ kind: 'selected', primary: endpoints[1], extraCount: 2 })
    })

    it('reports offline rather than automatic when every target went away', () => {
        expect(summarizeAppTargets(['gone'], endpoints)).toEqual({ kind: 'offline', count: 1 })
    })
})

describe('shouldShowAppTargetSelector', () => {
    it('hides the control for namespaces without the feature', () => {
        expect(shouldShowAppTargetSelector(undefined)).toBe(false)
        expect(shouldShowAppTargetSelector({ endpointIds: [], endpoints: [] })).toBe(false)
    })

    it('hides the control for a response without the target arrays', () => {
        const malformed = { success: true } as unknown as { endpointIds: string[]; endpoints: unknown[] }
        expect(shouldShowAppTargetSelector(malformed)).toBe(false)
        expect(shouldShowAppTargetSelector({ endpointIds: ['a'] } as unknown as { endpointIds: string[]; endpoints: unknown[] })).toBe(false)
    })

    it('shows it for a connected endpoint or an existing (even offline) target', () => {
        expect(shouldShowAppTargetSelector({ endpointIds: [], endpoints: [endpoint('a')] })).toBe(true)
        expect(shouldShowAppTargetSelector({ endpointIds: ['gone'], endpoints: [] })).toBe(true)
    })
})

describe('formatAppEndpointLabel', () => {
    it('joins the app label and the document name', () => {
        expect(formatAppEndpointLabel(endpoint('tower'), 'No document')).toBe('Rhino · tower.3dm')
        expect(formatAppEndpointLabel(endpoint('x', { app: 'revit', document: null }), 'No document')).toBe('Revit · No document')
        expect(formatAppEndpointLabel(endpoint('x', { document: { id: 'd', name: '  ' } }), 'No document')).toBe('Rhino · No document')
    })

    it('names a third-party MCP server instead of a document', () => {
        const server = { id: 'rhinomcp', name: 'RhinoMCP', version: '0.3.1' }
        expect(formatAppEndpointLabel(endpoint('x', { app: 'mcp', document: null, mcpServer: server }), 'No document')).toBe('MCP · RhinoMCP')
        expect(formatAppEndpointLabel(endpoint('x', { app: 'mcp', document: null, mcpServer: { ...server, name: ' ' } }), 'No document')).toBe('MCP · rhinomcp')
        expect(formatAppEndpointLabel(endpoint('x', { app: 'mcp', document: null }), 'No document')).toBe('MCP')
    })
})
