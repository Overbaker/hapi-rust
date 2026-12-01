import { describe, expect, it } from 'bun:test'
import { suggestMcpToolTier } from './suggest'

const s = (name: string, properties: Record<string, unknown> = {}) =>
    suggestMcpToolTier({ name, description: '', inputSchema: { type: 'object', properties } })

describe('suggestMcpToolTier', () => {
    it('follows the review guide for the tools seen in RhinoAI and Revit MCP', () => {
        const pick = (name: string, props?: Record<string, unknown>) => {
            const r = s(name, props)
            return r.decision === 'reject' ? 'reject' : `${r.tier}${r.confirmInApp ? '+confirm' : ''}`
        }
        expect(pick('get_element_data')).toBe('read')
        expect(pick('list_slots')).toBe('read')
        expect(pick('g1_search_components')).toBe('read')
        expect(pick('set_camera')).toBe('read')
        expect(pick('zoom_to_object')).toBe('read')
        expect(pick('run_python')).toBe('script+confirm')
        expect(pick('run_csharp')).toBe('script+confirm')
        expect(pick('run_command')).toBe('script+confirm')
        expect(pick('execute_rhinoscript_python_code')).toBe('script+confirm')
        expect(pick('save_doc', { path: {} })).toBe('reject')
        expect(pick('export_views', { directoryPath: {}, viewIds: {} })).toBe('reject')
        expect(pick('g1_clear_canvas')).toBe('write+confirm')
        expect(pick('close_slot')).toBe('write+confirm')
        expect(pick('spawn_slot')).toBe('write+confirm')
        expect(pick('g1_place_component')).toBe('write')
        expect(pick('set_layer_material')).toBe('write')
    })
})
