import { describe, expect, it } from 'vitest'
import type { AppBridgeSessionEndpoint } from '@hapi/protocol/appBridge'
import { APP_TOOL_DEFINITIONS, APP_TOOL_NAMES, describeEndpoint, formatAppCall, formatAppList, formatAppTools } from './appTools'

const endpoint: AppBridgeSessionEndpoint = {
    id: 'abc123',
    app: 'rhino',
    appVersion: '8.0',
    pluginVersion: '0.1.0',
    machineName: 'DESK-1',
    label: 'Desk',
    document: { id: 'd', name: 'tower.3dm' },
    paused: false,
    toolCount: 2,
    connectedAt: 1,
    target: true
}
const LINE = 'abc123 · rhino 8.0 · document "tower.3dm" · on DESK-1 (Desk) · current target'

// The expected strings are duplicated in crates/hapi-wrapper-core/src/mcp/app.rs
// tests: both implementations must produce the same text for agents.
describe('app bridge tool formatting', () => {
    it('lists endpoints', () => {
        expect(formatAppList({ endpoints: [endpoint] })).toBe(`Connected desktop apps:\n- ${LINE}`)
        expect(formatAppList({ endpoints: [] })).toMatch(/^No desktop app is connected/)
        expect(describeEndpoint({ ...endpoint, document: null, paused: true, target: false }))
            .toBe('abc123 · rhino 8.0 · no document open · on DESK-1 (Desk) · paused by user')
    })

    it('lists tools in a stable key order and flags disabled write tools', () => {
        const out = formatAppTools({
            endpoint,
            guidance: 'Model in metres.',
            tools: [
                { name: 'a', title: 'A', description: 'd', tier: 'read', enabled: true, inputSchema: { type: 'object' } },
                { name: 'b', title: 'B', description: 'e', tier: 'write', enabled: false, inputSchema: { type: 'object' } },
                { name: 'c', title: 'C', description: 'f', tier: 'script', enabled: false, confirmInApp: true, inputSchema: { type: 'object' } }
            ]
        })
        expect(out).toBe(
            `{"endpoint":${JSON.stringify(LINE)},"guidance":"Model in metres.","tools":[`
            + '{"name":"a","tier":"read","description":"d","inputSchema":{"type":"object"}},'
            + '{"name":"b","tier":"write","disabled":"write tools are turned off by the user for this app","description":"e","inputSchema":{"type":"object"}},'
            + '{"name":"c","tier":"script","disabled":"scripts are turned off by the user for this app","confirm":"the user confirms every call of this tool in the app","description":"f","inputSchema":{"type":"object"}}]}'
        )
        expect(formatAppTools({ endpoint, guidance: '', tools: [] })).toBe(`{"endpoint":${JSON.stringify(LINE)},"tools":[]}`)
    })

    it('formats call failures with candidates and passes images through', () => {
        const failed = formatAppCall({
            ok: false,
            error: { code: 'ambiguous_endpoint', message: 'Pick one.' },
            candidates: [endpoint]
        })
        expect(failed.isError).toBe(true)
        expect(failed.content[0]).toEqual({ type: 'text', text: `ambiguous_endpoint: Pick one.\nConnected app windows:\n- ${LINE}` })

        const ok = formatAppCall({
            ok: true,
            content: [{ type: 'text', text: '{}' }, { type: 'image', mimeType: 'image/png', data: 'AAAA' }]
        })
        expect(ok.isError).toBeUndefined()
        expect(ok.content).toEqual([{ type: 'text', text: '{}' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }])
        expect(formatAppCall({ ok: true }).content).toEqual([{ type: 'text', text: 'Done.' }])
    })

    it('defines exactly the three fixed tools', () => {
        expect(Object.keys(APP_TOOL_DEFINITIONS)).toEqual([...APP_TOOL_NAMES])
    })
})
