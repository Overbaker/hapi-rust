import { describe, expect, it } from 'vitest'
import { getAutoPermissionModeForFlavor } from './autoPermissionMode'

describe('getAutoPermissionModeForFlavor', () => {
    it.each([
        ['claude', 'auto'],
        ['codex', 'autoReview'],
        ['cursor', 'autoReview'],
        ['grok', 'auto'],
        ['opencode', null],
        ['pi', null],
    ])('%s -> %s', (flavor, expected) => {
        expect(getAutoPermissionModeForFlavor(flavor)).toBe(expected)
    })
})
