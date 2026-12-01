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
            model: 'gpt-5.6-sol',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'xhigh',
            permissionMode: 'read-only'
        })
        savePreferredLaunchSettings('machine-1', 'claude', {
            model: 'opus',
            cursorSelectedBase: 'auto',
            effort: 'high',
            modelReasoningEffort: 'default'
        })
        savePreferredLaunchSettings('machine-2', 'codex', {
            model: 'gpt-5.6-terra',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'max'
        })

        expect(loadPreferredLaunchSettings('machine-1', 'codex')).toEqual({
            model: 'gpt-5.6-sol',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'xhigh',
            permissionMode: 'read-only'
        })
        expect(loadPreferredLaunchSettings('machine-1', 'claude')).toEqual({
            model: 'opus',
            cursorSelectedBase: 'auto',
            effort: 'high',
            modelReasoningEffort: 'default'
        })
        expect(loadPreferredLaunchSettings('machine-2', 'codex')).toEqual({
            model: 'gpt-5.6-terra',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'max'
        })
    })

    it('drops stale Safe Yolo preferences for new Codex sessions', () => {
        const stale = { model: 'auto', cursorSelectedBase: 'auto', effort: 'auto',
            modelReasoningEffort: 'default', permissionMode: 'safe-yolo' } as const
        savePreferredLaunchSettings('machine-1', 'codex', stale)
        const loaded = loadPreferredLaunchSettings('machine-1', 'codex')
        expect(loaded?.permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('codex', loaded, true).permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('codex', stale, true).permissionMode).toBe('default')
    })

    it('returns null when no launch settings were saved for the target', () => {
        savePreferredLaunchSettings('machine-1', 'codex', {
            model: 'gpt-5.6-sol',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'high'
        })

        expect(loadPreferredLaunchSettings('machine-2', 'codex')).toBeNull()
        expect(loadPreferredLaunchSettings('machine-1', 'claude')).toBeNull()
    })

    it('fills missing optional launch fields from older stored values', () => {
        localStorage.setItem(
            'hapi:newSession:launchSettings:v1:machine-1:codex',
            JSON.stringify({ model: 'gpt-5.6-sol' })
        )

        expect(loadPreferredLaunchSettings('machine-1', 'codex')).toEqual({
            model: 'gpt-5.6-sol',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default'
        })
    })

    it('ignores malformed launch settings', () => {
        localStorage.setItem(
            'hapi:newSession:launchSettings:v1:machine-1:codex',
            '{not-json'
        )
        expect(loadPreferredLaunchSettings('machine-1', 'codex')).toBeNull()

        localStorage.setItem(
            'hapi:newSession:launchSettings:v1:machine-1:codex',
            JSON.stringify({ model: 42 })
        )
        expect(loadPreferredLaunchSettings('machine-1', 'codex')).toBeNull()
    })

    it('keeps a remembered Claude model the built-in list lacks, but drops an unknown effort', () => {
        // Claude models come from the machine's catalog; a pinned model it no
        // longer lists is shown as such rather than silently replaced.
        expect(resolvePreferredLaunchSettings('claude', {
            model: 'claude-opus-4-1',
            cursorSelectedBase: 'auto',
            effort: 'ultra',
            modelReasoningEffort: 'default'
        })).toEqual({
            model: 'claude-opus-4-1',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default',
            permissionMode: 'default'
        })
    })

    it('keeps dynamic model values for catalog validation after restore', () => {
        expect(resolvePreferredLaunchSettings('codex', {
            model: 'gpt-5.6-sol',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'xhigh',
            permissionMode: 'read-only'
        })).toEqual({
            model: 'gpt-5.6-sol',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'xhigh',
            permissionMode: 'read-only'
        })
    })

    it('does not reset a remembered Kimi alias against the static Default-only list', () => {
        // Kimi's catalog is dynamic; validating against MODEL_OPTIONS.kimi
        // (only 'auto') must not turn a saved alias back into Default before
        // the real catalog arrives.
        expect(resolvePreferredLaunchSettings('kimi', {
            model: 'GLM-5.3-flash',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default'
        })).toEqual({
            model: 'GLM-5.3-flash',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default',
            permissionMode: 'default'
        })
    })

    it('falls back when a remembered permission mode is invalid for the agent', () => {
        expect(resolvePreferredLaunchSettings('codex', {
            model: 'auto',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default',
            permissionMode: 'bypassPermissions'
        })).toEqual({
            model: 'auto',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default',
            permissionMode: 'default'
        })
    })

    it('migrates the legacy YOLO preference for Codex only', () => {
        savePreferredYoloMode(true)

        expect(resolvePreferredLaunchSettings('codex', null, true).permissionMode).toBe('yolo')
        expect(resolvePreferredLaunchSettings('copilot', null, true).permissionMode).toBe('default')
        expect(resolvePreferredLaunchSettings('codex', null, false).permissionMode).toBe('default')
    })

    it('migrates the legacy YOLO preference for Claude to bypassPermissions', () => {
        expect(resolvePreferredLaunchSettings('claude', null, true).permissionMode).toBe('bypassPermissions')
        expect(resolvePreferredLaunchSettings('claude', null, false).permissionMode).toBe('default')
    })

    it('round-trips a Claude permission mode through storage', () => {
        savePreferredLaunchSettings('machine-1', 'claude', {
            model: 'auto',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default',
            permissionMode: 'plan'
        })

        expect(loadPreferredLaunchSettings('machine-1', 'claude')).toEqual({
            model: 'auto',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default',
            permissionMode: 'plan'
        })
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

    it('uses hub permission mode when launch preferences have none', () => {
        expect(resolvePreferredLaunchSettings('codex', null, null, 'yolo').permissionMode).toBe('yolo')
        expect(resolvePreferredLaunchSettings('claude', null, null, 'bypassPermissions')).toEqual({
            model: 'auto',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default',
            permissionMode: 'bypassPermissions'
        })
    })

    it('maps hub yolo through resolvePermissionModeForFlavor before seeding', () => {
        expect(resolvePreferredLaunchSettings('claude', null, null, 'yolo').permissionMode)
            .toBe('bypassPermissions')
        expect(resolvePreferredLaunchSettings('cursor', null, null, 'yolo').permissionMode)
            .toBe('yolo')
    })

    it('migrates a saved Cursor YOLO=false toggle over hub yolo', () => {
        expect(resolvePreferredLaunchSettings('cursor', null, false, 'yolo').permissionMode)
            .toBe('default')
        expect(resolvePreferredLaunchSettings('cursor', null, true).permissionMode)
            .toBe('yolo')
    })

    it('falls back to Default for an unsupported saved mode instead of hub yolo', () => {
        expect(resolvePreferredLaunchSettings('codex', {
            model: 'auto',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default',
            permissionMode: 'safe-yolo'
        }, null, 'yolo').permissionMode).toBe('default')
    })

    it.each([
        ['kimi', 'safe-yolo'],
        ['opencode', 'plan']
    ] as const)('restores remembered permission modes for %s', (agent, permissionMode) => {
        savePreferredLaunchSettings('machine-1', agent, {
            model: 'auto',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default',
            permissionMode
        })

        const preferred = loadPreferredLaunchSettings('machine-1', agent)
        expect(resolvePreferredLaunchSettings(agent, preferred).permissionMode).toBe(permissionMode)
    })

    it('drops an OpenCode reasoning value that is not offered at launch', () => {
        expect(resolvePreferredLaunchSettings('opencode', {
            model: 'provider/model',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'xhigh'
        })).toEqual({
            model: 'provider/model',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default',
            permissionMode: 'default'
        })
    })
})
