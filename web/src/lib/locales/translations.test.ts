import { describe, expect, it } from 'vitest'
import { PERMISSION_MODES } from '@hapi/protocol/modes'
import { en, ja, ru, zhCN, zhTW } from '@/lib/locales'

const SHIPPED_LOCALES = [
    ['zh-CN', zhCN],
    ['zh-TW', zhTW],
    ['ru', ru],
    ['ja', ja],
] as const

const NEW_SESSION_KEYS = [
    'newSession.heroTitle',
    'newSession.start',
    'newSession.startImport',
    'newSession.recentProjects',
    'newSession.newFolderPlaceholder',
    'newSession.createFolder',
    'newSession.creatingFolder',
    'newSession.createFolderFailed',
    'newSession.shortcuts.home',
    'newSession.shortcuts.thisPc',
    'newSession.agentAndModel',
    'newSession.advancedSettings',
    'newSession.rememberedHint',
    'newSession.noMatchingFolders',
    'newSession.showHiddenFolders',
    'newSession.searchingPaths',
    'newSession.runnerLastError',
    'newSession.pathIsFile',
    'newSession.enterFullMachinePath',
    'newSession.machineUnavailable',
    'newSession.startHere',
    'newSession.browser.showSidebar',
    'newSession.browser.hideSidebar',
    'newSession.browser.expand',
    'newSession.browser.collapse',
    'newSession.browser.pathHint',
    'newSession.browser.pathInput',
    'newSession.browser.newFolder',
    'newSession.browser.newFolderIn',
    'newSession.browser.columnName',
    'newSession.browser.columnModified',
    'newSession.browser.startHereLabel',
    'newSession.browser.noTarget',
    'newSession.browser.open',
    'newSession.browser.empty',
    'newSession.browser.largeFolder',
    'newSession.browser.notFound',
    'newSession.browser.noPermission',
    'newSession.browser.computers',
    'newSession.browser.places',
    'newSession.browser.goToPath',
    'newSession.browser.createAndOpen',
    'newSession.browser.listLabel',
    'newSession.separateFolder.hint',
    'newSession.separateFolder.hintDetail',
    'newSession.separateFolder.title',
    'newSession.separateFolder.dismiss',
    'newSession.separateFolder.name',
    'newSession.separateFolder.namePlaceholder',
    'newSession.separateFolder.expectedLocation',
    'newSession.separateFolder.expectedBranch',
    'newSession.separateFolder.suffixNote',
    'newSession.separateFolder.unchanged',
    'newSession.separateFolder.cursorManaged',
    'newSession.defaults.reuse',
    'newSession.defaults.effortDefault',
    'newSession.defaults.permissionDefault',
    'newSession.defaults.adjust',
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

    it('localizes the built-in task settings', () => {
        const keys = [
            ...PERMISSION_MODES.map(mode => `newSession.permissionMode.${mode}`),
            ...Object.keys(en).filter(key => key.startsWith('newSession.effort.') || key.startsWith('newSession.mode.'))
        ]
        for (const [locale, dict] of [['en', en], ...SHIPPED_LOCALES] as const) {
            for (const key of keys) {
                expect((dict as Record<string, string>)[key]?.trim(), `${locale} should translate ${key}`).toBeTruthy()
            }
        }
    })

    it.each(NEW_SESSION_KEYS)('localizes new session key %s in every shipped locale', (key) => {
        expect(en[key], 'en should define the key').toBeTruthy()
        for (const [locale, dict] of SHIPPED_LOCALES) {
            expect(dict[key], `${locale} should define the key`).toBeTruthy()
            expect(dict[key], `${locale} should not ship the English copy`).not.toBe(en[key])
            expect(dict[key].match(/\{\w+\}/g)?.sort()).toEqual(en[key].match(/\{\w+\}/g)?.sort())
        }
    })

    it('ships full key parity for zh-CN and zh-TW against en', () => {
        const enKeys = Object.keys(en)
        for (const [locale, dict] of [['zh-CN', zhCN], ['zh-TW', zhTW]] as const) {
            const missing = enKeys.filter((key) => !(key in dict))
            expect(missing, `${locale} is missing keys`).toEqual([])
        }
    })

    it('localizes the desktop app and MCP review keys with matching placeholders', () => {
        const keys = Object.keys(en).filter((key) => key.startsWith('settings.apps.') || key.startsWith('appBridge.')) as Array<keyof typeof en>
        expect(keys).toContain('settings.apps.mcp.changed')
        expect(keys).toContain('settings.apps.script.warning')
        for (const [locale, dict] of [['en', en], ...SHIPPED_LOCALES] as const) {
            for (const key of keys) {
                const value = (dict as Record<string, string>)[key]
                expect(value?.trim(), `${locale} should translate ${key}`).toBeTruthy()
                expect(value.match(/\{\w+\}/g)?.sort(), `${locale} ${key} placeholders`).toEqual(en[key].match(/\{\w+\}/g)?.sort())
                expect(value, `${locale} ${key} uses the product name`).not.toContain('HAPI Bridge')
            }
        }
    })
})
