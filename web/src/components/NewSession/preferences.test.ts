import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    loadPreferredAgent,
    loadPreferredLaunchSettings,
    loadPreferredYoloMode,
    loadProjectAgent,
    PROJECT_AGENTS_STORAGE_KEY,
    resolvePreferredLaunchSettings,
    savePreferredAgent,
    savePreferredLaunchSettings,
    savePreferredYoloMode,
    saveProjectAgent,
    seedNewSessionFromPeerSpawnDefaults,
} from './preferences'

describe('NewSession preferences', () => {
    beforeEach(() => {
        localStorage.clear()
    })

    it('loads defaults when storage is empty', () => {
        expect(loadPreferredAgent()).toBe('claude')
        expect(loadPreferredYoloMode()).toBe(true)
    })

    it('loads saved values from storage', () => {
        localStorage.setItem('hapi:newSession:agent', 'codex')
        localStorage.setItem('hapi:newSession:yolo', 'true')

        expect(loadPreferredAgent()).toBe('codex')
        expect(loadPreferredYoloMode()).toBe(true)
    })

    it('falls back to default agent on invalid stored value', () => {
        localStorage.setItem('hapi:newSession:agent', 'unknown-agent')

        expect(loadPreferredAgent()).toBe('claude')
    })

    it('persists new values to storage', () => {
        savePreferredAgent('gemini')
        savePreferredYoloMode(true)

        expect(localStorage.getItem('hapi:newSession:agent')).toBe('gemini')
        expect(localStorage.getItem('hapi:newSession:yolo')).toBe('true')
    })

    it('round-trips and updates the project Agent per machine and path', () => {
        saveProjectAgent('machine-1', '/repo', 'claude', 1)
        saveProjectAgent('machine-2', '/repo', 'grok', 2)
        saveProjectAgent('machine-1', '/other', 'claude', 3)
        saveProjectAgent('machine-1', '/repo', 'codex', 4)

        expect(loadProjectAgent('machine-1', '/repo')).toBe('codex')
        expect(loadProjectAgent('machine-2', '/repo')).toBe('grok')
        expect(loadProjectAgent('machine-1', '/other')).toBe('claude')
        expect(loadProjectAgent('machine-2', '/other')).toBeNull()
        expect(JSON.parse(localStorage.getItem(PROJECT_AGENTS_STORAGE_KEY)!)).toEqual([
            { machineId: 'machine-1', pathKey: '/repo', agent: 'codex', at: 4 },
            { machineId: 'machine-1', pathKey: '/other', agent: 'claude', at: 3 },
            { machineId: 'machine-2', pathKey: '/repo', agent: 'grok', at: 2 }
        ])
    })

    it('keeps the newest 50 project records by timestamp', () => {
        for (let at = 55; at >= 1; at -= 1) {
            saveProjectAgent('machine-1', `/repo-${at}`, 'claude', at)
        }

        const records = JSON.parse(localStorage.getItem(PROJECT_AGENTS_STORAGE_KEY)!)
        expect(records).toHaveLength(50)
        expect(records.map((record: { at: number }) => record.at)).toEqual(
            Array.from({ length: 50 }, (_, index) => 55 - index)
        )
    })

    it.each([
        'invalid JSON',
        '{}',
        '[null]',
        '[{"machineId":"machine-1","pathKey":"/repo","agent":"gemini","at":1}]',
        '[{"machineId":"machine-1","pathKey":"/repo","agent":"claude","at":"1"}]'
    ])('treats corrupt project storage as empty (%s)', (raw) => {
        localStorage.setItem(PROJECT_AGENTS_STORAGE_KEY, raw)
        expect(loadProjectAgent('machine-1', '/repo')).toBeNull()
        saveProjectAgent('machine-1', '/repo', 'codex', 2)
        expect(loadProjectAgent('machine-1', '/repo')).toBe('codex')
    })

    it('preserves valid project records while filtering malformed records', () => {
        const record = { machineId: 'machine-1', pathKey: '/repo', agent: 'claude', at: 1 }
        localStorage.setItem(PROJECT_AGENTS_STORAGE_KEY, JSON.stringify([
            record, { agent: 'codex' }, { ...record, agent: 'gemini', at: 3 }, null
        ]))

        expect(loadProjectAgent('machine-1', '/repo')).toBe('claude')
        saveProjectAgent('machine-1', '/other', 'codex', 2)
        expect(JSON.parse(localStorage.getItem(PROJECT_AGENTS_STORAGE_KEY)!)).toEqual([
            { machineId: 'machine-1', pathKey: '/other', agent: 'codex', at: 2 },
            record
        ])
    })

    it('handles storage throwing on project reads and writes', () => {
        const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('Storage is blocked')
        })
        const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('Storage is blocked')
        })
        try {
            expect(loadProjectAgent('machine-1', '/repo')).toBeNull()
            expect(() => saveProjectAgent('machine-1', '/repo', 'codex', 1)).not.toThrow()
            expect(write).toHaveBeenCalledOnce()
        } finally {
            read.mockRestore()
            write.mockRestore()
        }
    })

    it('round-trips launch settings per machine and agent', () => {
        savePreferredLaunchSettings('machine-1', 'codex', {
            effort: 'auto',
            modelReasoningEffort: 'xhigh',
            serviceTier: 'fast'
        })
        savePreferredLaunchSettings('machine-1', 'claude', {
            effort: 'high',
            modelReasoningEffort: 'default'
        })

        expect(loadPreferredLaunchSettings('machine-1', 'codex')).toEqual({
            effort: 'auto',
            modelReasoningEffort: 'xhigh',
            serviceTier: 'fast'
        })
        expect(loadPreferredLaunchSettings('machine-1', 'claude')).toEqual({
            effort: 'high',
            modelReasoningEffort: 'default'
        })
        expect(loadPreferredLaunchSettings('machine-2', 'codex')).toBeNull()
    })

    it('ignores model and permission mode remembered by older builds (#2063)', () => {
        localStorage.setItem(
            'hapi:newSession:launchSettings:v1:machine-1:claude',
            JSON.stringify({ model: 'auto', cursorSelectedBase: 'auto', effort: 'high', permissionMode: 'default' })
        )
        const loaded = loadPreferredLaunchSettings('machine-1', 'claude')
        expect(loaded).toEqual({ effort: 'high', modelReasoningEffort: 'default' })
        expect(resolvePreferredLaunchSettings('claude', loaded, 'yolo').permissionMode).toBe('bypassPermissions')
    })

    it('ignores malformed launch settings', () => {
        localStorage.setItem('hapi:newSession:launchSettings:v1:machine-1:codex', '{not-json')
        expect(loadPreferredLaunchSettings('machine-1', 'codex')).toBeNull()
    })

    it('drops an unknown Claude effort', () => {
        expect(resolvePreferredLaunchSettings('claude', { effort: 'ultra', modelReasoningEffort: 'default' }))
            .toEqual({ effort: 'auto', modelReasoningEffort: 'default', permissionMode: 'default' })
    })

    it('drops an OpenCode reasoning value that is not offered at launch', () => {
        expect(resolvePreferredLaunchSettings('opencode', { effort: 'auto', modelReasoningEffort: 'xhigh' }))
            .toEqual({ effort: 'auto', modelReasoningEffort: 'default', permissionMode: 'default' })
    })

    it('takes the permission mode from the hub, mapped to a launchable mode', () => {
        expect(resolvePreferredLaunchSettings('codex', null, 'yolo').permissionMode).toBe('yolo')
        expect(resolvePreferredLaunchSettings('claude', null, 'yolo').permissionMode).toBe('bypassPermissions')
        expect(resolvePreferredLaunchSettings('cursor', null, 'yolo').permissionMode).toBe('yolo')
        expect(resolvePreferredLaunchSettings('codex', null, 'read-only').permissionMode).toBe('read-only')
        expect(resolvePreferredLaunchSettings('codex', null, 'acceptEdits').permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('codex', null).permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('pi', null, 'yolo').permissionMode).toBeUndefined()
    })

    it('seeds New Session agent and permission from hub peerSpawnDefaults', () => {
        expect(seedNewSessionFromPeerSpawnDefaults({
            agent: 'cursor',
            permissionMode: 'yolo',
            models: { claude: 'sonnet', cursor: 'auto' }
        })).toEqual({
            agent: 'cursor',
            yoloMode: true,
            permissionMode: 'yolo',
            model: 'auto'
        })

        expect(seedNewSessionFromPeerSpawnDefaults({
            agent: 'claude',
            permissionMode: 'bypassPermissions',
            models: { claude: 'opus' }
        })).toEqual({
            agent: 'claude',
            yoloMode: true,
            permissionMode: 'bypassPermissions',
            model: 'opus'
        })

        expect(seedNewSessionFromPeerSpawnDefaults({
            agent: 'codex',
            permissionMode: 'read-only',
            models: {}
        })).toEqual({
            agent: 'codex',
            yoloMode: false,
            permissionMode: 'read-only',
            model: undefined
        })
    })
})
