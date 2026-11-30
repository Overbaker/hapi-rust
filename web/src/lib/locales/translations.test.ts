import { describe, expect, it } from 'vitest'
import { en, ja, ru, zhCN, zhTW } from '@/lib/locales'

const SHIPPED_LOCALES = [
    ['zh-CN', zhCN],
    ['zh-TW', zhTW],
    ['ru', ru],
    ['ja', ja],
] as const

const NEW_SESSION_KEYS = [
    'newSession.heroTitle',
    'newSession.promptPlaceholder',
    'newSession.promptSubhint',
    'newSession.start',
    'newSession.recentProjects',
    'newSession.chooseFolder',
    'newSession.createProjectDirect',
    'newSession.selectFolder',
    'newSession.confirmFolder',
    'newSession.folderSearchPlaceholder',
    'newSession.pathPasteHint',
    'newSession.createAndUsePath',
    'newSession.useTypedPath',
    'newSession.newFolderHere',
    'newSession.newFolderPlaceholder',
    'newSession.createFolder',
    'newSession.creatingFolder',
    'newSession.createFolderFailed',
    'newSession.shortcuts.recent',
    'newSession.shortcuts.home',
    'newSession.shortcuts.thisPc',
    'newSession.agentAndModel',
    'newSession.advancedSettings',
    'newSession.rememberedHint',
    'newSession.importLocalHistory',
    'newSession.sessionType.simpleShort',
    'newSession.sessionType.worktreeShort',
    'newSession.folderSelected',
    'newSession.noMatchingFolders',
    'newSession.openFolder',
    'newSession.showHiddenFolders',
    'newSession.go',
    'newSession.noFolderSelected',
    'newSession.pastePath',
    'newSession.searchingPaths',
    'newSession.matchingPaths',
    'newSession.currentDirectoryFolders',
] as const

describe('localized strings', () => {
    it.each([
        'tool.waitingForReply',
        'session.item.hibernated',
        'session.hibernated.hint',
        'session.composer.waking',
        'session.action.wake',
        'sessions.view.status.hibernated',
        'terminal.hibernated',
    ] as const)('localizes %s in every shipped locale', (key) => {
        for (const [locale, dict] of SHIPPED_LOCALES) {
            expect(dict[key], `${locale} should define the key`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(en[key])
        }
    })

    it.each(NEW_SESSION_KEYS)('localizes new session key %s in every shipped locale', (key) => {
        expect(en[key], 'en should define the key').toBeTruthy()
        for (const [locale, dict] of SHIPPED_LOCALES) {
            expect(dict[key], `${locale} should define the key`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(en[key])
        }
    })

    it('ships full key parity for zh-CN and zh-TW against en', () => {
        const enKeys = Object.keys(en)
        for (const [locale, dict] of [['zh-CN', zhCN], ['zh-TW', zhTW]] as const) {
            const missing = enKeys.filter((key) => !(key in dict))
            expect(missing, `${locale} is missing keys`).toEqual([])
        }
    })
})
