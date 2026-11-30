import { describe, expect, it } from 'vitest'
import {
    getFriendlyFolderName,
    getParentDisplayPath,
    getPathDisplayName,
    isWindowsPath,
    joinMachinePath,
    parentMachinePath,
    parsePathBreadcrumbs,
    rankPathSuggestions,
    resolveUserPathInput,
    machinePathKey,
    sanitizeUserPathInput,
    splitPathForCompletion,
} from './path'

describe('getPathDisplayName', () => {
    it('keeps the final two segments for nested POSIX paths', () => {
        expect(getPathDisplayName('/home/user/coding/hapi')).toBe('coding/hapi')
    })

    it('supports Windows path separators', () => {
        expect(getPathDisplayName('C:\\Users\\Ananovo\\Downloads\\Agent\\Hapi')).toBe('Agent/Hapi')
    })

    it('keeps short paths and the fallback group unchanged', () => {
        expect(getPathDisplayName('hapi')).toBe('hapi')
        expect(getPathDisplayName('Other')).toBe('Other')
        expect(getPathDisplayName('')).toBe('')
    })
})

describe('sanitizeUserPathInput', () => {
    it('strips matching surrounding double or single quotes and trims whitespace', () => {
        expect(sanitizeUserPathInput('  "D:\\Projects\\my app"  ')).toBe('D:\\Projects\\my app')
        expect(sanitizeUserPathInput("'/root/hapi-rust'")).toBe('/root/hapi-rust')
    })

    it('does not strip unmatched quotes', () => {
        expect(sanitizeUserPathInput('"D:\\Projects\\my app')).toBe('"D:\\Projects\\my app')
    })

    it('normalizes bare Windows drive letters', () => {
        expect(sanitizeUserPathInput('C:')).toBe('C:\\')
        expect(sanitizeUserPathInput(' "d:" ')).toBe('d:\\')
    })
})

describe('isWindowsPath', () => {
    it('detects Windows drive letters, backslashes, and UNC paths', () => {
        expect(isWindowsPath('C:\\Users\\me')).toBe(true)
        expect(isWindowsPath('D:/Projects/app')).toBe(true)
        expect(isWindowsPath('C:')).toBe(true)
        expect(isWindowsPath('\\\\server\\share\\dir')).toBe(true)
        expect(isWindowsPath('sub\\dir')).toBe(true)
    })

    it('returns false for POSIX paths and plain keywords', () => {
        expect(isWindowsPath('/root/hapi-rust')).toBe(false)
        expect(isWindowsPath('/')) .toBe(false)
        expect(isWindowsPath('hapi')).toBe(false)
    })
})

describe('getFriendlyFolderName', () => {
    it('returns clean folder names without parent prefixes', () => {
        expect(getFriendlyFolderName('/root/airhub-wt')).toBe('airhub-wt')
        expect(getFriendlyFolderName('/root/airhub-wt/')).toBe('airhub-wt')
        expect(getFriendlyFolderName('D:\\Projects\\my-website')).toBe('my-website')
        expect(getFriendlyFolderName('D:/Projects/my-website/')).toBe('my-website')
    })

    it('preserves filesystem roots cleanly', () => {
        expect(getFriendlyFolderName('/')).toBe('/')
        expect(getFriendlyFolderName('C:\\')).toBe('C:\\')
        expect(getFriendlyFolderName('C:/')).toBe('C:\\')
        expect(getFriendlyFolderName('C:')).toBe('C:\\')
        expect(getFriendlyFolderName('')).toBe('')
    })
})

describe('getParentDisplayPath & parentMachinePath', () => {
    it('returns formatted parent paths for POSIX and Windows', () => {
        expect(parentMachinePath('/root/hapi-rust')).toBe('/root')
        expect(parentMachinePath('/root')).toBe('/')
        expect(parentMachinePath('D:\\Projects\\my-app')).toBe('D:\\Projects')
        expect(parentMachinePath('D:\\Projects')).toBe('D:\\')
        expect(parentMachinePath('D:/Projects/my-app/')).toBe('D:\\Projects')
        expect(parentMachinePath('\\\\server\\share\\sub')).toBe('\\\\server\\share')
    })

    it('returns null / empty string at filesystem roots', () => {
        expect(parentMachinePath('/')).toBeNull()
        expect(parentMachinePath('C:\\')).toBeNull()
        expect(parentMachinePath('C:')).toBeNull()
        expect(parentMachinePath('\\\\server\\share')).toBeNull()
        expect(getParentDisplayPath('/')).toBe('')
        expect(getParentDisplayPath('C:\\')).toBe('')
        expect(getParentDisplayPath('D:\\Projects\\my-app')).toBe('D:\\Projects')
    })
})

describe('joinMachinePath', () => {
    it('joins POSIX paths with forward slashes', () => {
        expect(joinMachinePath('/root', 'hapi-rust')).toBe('/root/hapi-rust')
        expect(joinMachinePath('/root/', 'hapi-rust')).toBe('/root/hapi-rust')
        expect(joinMachinePath('/', 'root')).toBe('/root')
    })

    it('joins Windows paths with backslashes', () => {
        expect(joinMachinePath('D:\\', 'Projects')).toBe('D:\\Projects')
        expect(joinMachinePath('D:', 'Projects')).toBe('D:\\Projects')
        expect(joinMachinePath('D:\\Projects', 'my-app')).toBe('D:\\Projects\\my-app')
        expect(joinMachinePath('D:/Projects', 'my-app', 'win32')).toBe('D:\\Projects\\my-app')
        expect(joinMachinePath('projects', 'my-app', 'win32')).toBe('projects\\my-app')
    })
})

describe('parsePathBreadcrumbs', () => {
    it('parses Windows paths into drive and folder segments', () => {
        expect(parsePathBreadcrumbs('D:\\Projects\\my-app')).toEqual([
            { label: 'D:', path: 'D:\\' },
            { label: 'Projects', path: 'D:\\Projects' },
            { label: 'my-app', path: 'D:\\Projects\\my-app' },
        ])
        expect(parsePathBreadcrumbs('D:\\')).toEqual([
            { label: 'D:', path: 'D:\\' },
        ])
    })

    it('parses POSIX paths into root and folder segments', () => {
        expect(parsePathBreadcrumbs('/root/hapi-rust')).toEqual([
            { label: '/', path: '/' },
            { label: 'root', path: '/root' },
            { label: 'hapi-rust', path: '/root/hapi-rust' },
        ])
        expect(parsePathBreadcrumbs('/')).toEqual([
            { label: '/', path: '/' },
        ])
    })

    it('handles UNC paths and empty strings', () => {
        expect(parsePathBreadcrumbs('\\\\server\\share\\app')).toEqual([
            { label: '\\\\server\\share', path: '\\\\server\\share' },
            { label: 'app', path: '\\\\server\\share\\app' },
        ])
        expect(parsePathBreadcrumbs('')).toEqual([])
    })
})

describe('splitPathForCompletion', () => {
    it('splits POSIX paths with and without trailing slash', () => {
        expect(splitPathForCompletion('/root/ha')).toEqual({ parentDir: '/root', prefix: 'ha' })
        expect(splitPathForCompletion('/root/')).toEqual({ parentDir: '/root', prefix: '' })
        expect(splitPathForCompletion('/')).toEqual({ parentDir: '/', prefix: '' })
        expect(splitPathForCompletion('/ha')).toEqual({ parentDir: '/', prefix: 'ha' })
    })

    it('splits Windows paths including drive roots and quoted paste input', () => {
        expect(splitPathForCompletion('D:\\Projects\\my')).toEqual({ parentDir: 'D:\\Projects', prefix: 'my' })
        expect(splitPathForCompletion('D:\\Projects\\')).toEqual({ parentDir: 'D:\\Projects', prefix: '' })
        expect(splitPathForCompletion('D:\\')).toEqual({ parentDir: 'D:\\', prefix: '' })
        expect(splitPathForCompletion('D:\\Pro')).toEqual({ parentDir: 'D:\\', prefix: 'Pro' })
        expect(splitPathForCompletion('D:')).toEqual({ parentDir: 'D:\\', prefix: '' })
        expect(splitPathForCompletion('"D:\\Projects\\my"')).toEqual({ parentDir: 'D:\\Projects', prefix: 'my' })
    })

    it('returns null for plain keywords or empty input', () => {
        expect(splitPathForCompletion('hapi')).toBeNull()
        expect(splitPathForCompletion('   ')).toBeNull()
    })
})

describe('rankPathSuggestions', () => {
    it('ranks folder prefix before folder substring before full-path substring', () => {
        const candidates = [
            '/work/hapi-docs/notes',
            '/root/my-hapi',
            '/root/hapi-rust',
            '/root/hapi',
            '/tmp/unrelated',
        ]
        expect(rankPathSuggestions('hapi', candidates)).toEqual([
            '/root/hapi',
            '/root/hapi-rust',
            '/root/my-hapi',
            '/work/hapi-docs/notes',
        ])
    })

    it('matches case-insensitively and treats / and \\ equivalently', () => {
        const candidates = [
            'D:\\Projects\\My-App',
            'C:\\Work\\Other',
        ]
        expect(rankPathSuggestions('projects/my', candidates)).toEqual(['D:\\Projects\\My-App'])
        expect(rankPathSuggestions('PROJECTS\\MY', candidates)).toEqual(['D:\\Projects\\My-App'])
    })

    it('deduplicates candidates and preserves recency order within the same tier', () => {
        const candidates = [
            '/root/app-beta',
            '/root/app-alpha',
            '/root/app-beta',
        ]
        expect(rankPathSuggestions('app', candidates)).toEqual([
            '/root/app-beta',
            '/root/app-alpha',
        ])
    })
})

describe('paths entered on a runner', () => {
    it('expands home and pastes quoted paths using the runner separators', () => {
        expect(resolveUserPathInput('~/work', '/home/alex')).toBe('/home/alex/work')
        expect(resolveUserPathInput('~/', '/')).toBe('/')
        expect(resolveUserPathInput('~/', 'C:\\Users\\dev')).toBe('C:\\Users\\dev\\')
        expect(resolveUserPathInput('"D:/Projects/My Site"')).toBe('D:\\Projects\\My Site')
        expect(resolveUserPathInput('~alice', '/root')).toBe('~alice')
    })

    it('respects POSIX case and Windows aliases when comparing paths', () => {
        expect(machinePathKey('/work/Team')).not.toBe(machinePathKey('/work/team'))
        expect(machinePathKey('D:/Team/../Projects/')).toBe(machinePathKey('d:\\projects'))
        expect(machinePathKey('\\\\host\\share\\..\\branch')).toBe('//host/share/branch')
    })

    it('ranks prefixes and substrings above nonconsecutive letters', () => {
        expect(rankPathSuggestions('hpr', ['/x/hapi-run', '/x/our-hpr', '/x/hpr-docs', '/x/hello'])).toEqual([
            '/x/hpr-docs', '/x/our-hpr', '/x/hapi-run',
        ])
        expect(rankPathSuggestions('D:/Projects/hpr', ['D:/Other/hpr', 'd:\\projects\\hapi-run', 'D:/Projects/hpr-cli'])).toEqual([
            'D:/Projects/hpr-cli', 'd:\\projects\\hapi-run',
        ])
    })

    it('finds initials across parent and folder names after matching folder names', () => {
        const candidates = ['D:/Projects/atlas-web', '/work/project-atlas-web', 'D:/Archive/atlas-web']
        expect(rankPathSuggestions('prjatw', candidates)).toEqual([
            '/work/project-atlas-web', 'D:/Projects/atlas-web',
        ])
    })
})
