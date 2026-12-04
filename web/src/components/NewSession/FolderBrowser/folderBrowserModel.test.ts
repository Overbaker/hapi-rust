import { describe, expect, it } from 'vitest'
import { int, mulberry32, pick, string } from '@/test/seededRandom'
import type { MachineDirectoryEntry } from '@/types/api'
import {
    computeAutoCandidates,
    personalFolderCandidates,
    computeBreadcrumbs,
    computeParentPath,
    computeSuggestionRows,
    directoryCacheKey,
    DRIVES_VIEW,
    entryPath,
    isAbsoluteMachinePath,
    isDriveRoot,
    isFilesystemRoot,
    isPathWithinRoot,
    isProtectedLocation,
    isUncShareRoot,
    isWithinWorkspaceRoots,
    isWorktreeLocationAllowed,
    normalizeMachinePath,
    resolveBrowserTarget,
    toWorktreeSlug,
    worktreePreview,
} from './folderBrowserModel'

const seeds = Array.from({ length: 200 }, (_, seed) => seed)
const alphabet = 'Abcdef123456789'
const directory = (name: string, isGitRepo?: boolean): MachineDirectoryEntry => ({ name, type: 'directory', isGitRepo })
const file = (name: string): MachineDirectoryEntry => ({ name, type: 'file' })

describe('folder browser paths', () => {
    it.each([
        ['/work//a/.././', undefined, '/work'],
        ['/../../..', 'linux', '/'],
        ['///work//repo', 'linux', '/work/repo'],
        ['/work/Foo\\Bar//.', 'linux', '/work/Foo\\Bar'],
        ['D:', undefined, 'D:\\'],
        ['d:', 'win32', 'd:\\'],
        ['C:/a//../../..', 'win32', 'C:\\'],
        ['a/../../b', 'linux', '../b'],
        ['//SERVER/Share/sub/../../..', undefined, '\\\\SERVER\\Share'],
        ['\\\\server\\share\\..\\a\\.\\b', 'win32', '\\\\server\\share\\a\\b'],
    ])('normalizes %s using platform %s', (path, platform, normalized) => {
        expect(normalizeMachinePath(path, platform)).toBe(normalized)
    })

    it.each([
        ['C:', undefined, 'c:/'],
        ['c:/projects/..', 'win32', 'c:/'],
        ['//SERVER/Share/./repo//', undefined, '//server/share/repo'],
        ['\\\\server\\share\\repo\\', 'win32', '//server/share/repo'],
        ['/work/Foo\\Bar/./', 'linux', '/work/Foo\\Bar'],
        ['/work/foo/bar', 'linux', '/work/foo/bar'],
        ['//SERVER/Share', 'linux', '/SERVER/Share'],
    ])('keys %s using platform %s', (path, platform, expected) => {
        expect(directoryCacheKey(path, platform)).toBe(expected)
    })

    it.each(['//Server/Share/', '\\\\server\\share', '//server/share/child/..'])('protects UNC root %s', (path) => {
        expect(isUncShareRoot(path)).toBe(true)
        expect(isFilesystemRoot(path)).toBe(true)
        expect(isUncShareRoot(path + (path.endsWith('/') ? '' : '/') + 'child')).toBe(false)
    })

    it.each(['C:', 'C:\\', 'c:/'])('recognizes %s as a drive and filesystem root', (path) => {
        expect(isDriveRoot(path)).toBe(true)
        expect(isFilesystemRoot(path)).toBe(true)
    })

    it.each(['/', DRIVES_VIEW, '/work', 'C:\\Users'])('recognizes %s as distinct from a drive root', (path) => {
        expect(isDriveRoot(path)).toBe(false)
    })

    it.each(['/work', '~/work', 'D:', '\\\\host\\share'])('recognizes %s as an absolute machine path', (path) => {
        expect(isAbsoluteMachinePath(path)).toBe(true)
    })

    it.each([
        { currentDir: '/home', selectedPath: '/home/src', expected: '/home/src' },
        { currentDir: '/', selectedPath: '/home', expected: '/home' },
        { currentDir: '/work', selectedPath: 'D:', expected: '/work' },
        { currentDir: '/work', selectedPath: null, expected: '/work' },
        { currentDir: '/home', selectedPath: null, expected: null },
        { currentDir: null, selectedPath: null, expected: null },
    ])('resolves a target for $currentDir with selection $selectedPath', ({ expected, ...input }) => {
        expect(resolveBrowserTarget({ ...input, homeDir: '/home' })).toBe(expected)
    })

    it.each(seeds)('P4 keeps roots and the current home out of the launch target (seed %i)', (seed) => {
        const random = mulberry32(seed)
        const drive = string(random, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 1)
        const root = pick(random, ['/', DRIVES_VIEW, `${drive}:`, `${drive.toLowerCase()}:\\`, `${drive}:/`])
        const folder = string(random, alphabet, int(random, 1, 24))
        const homeDir = `${drive}:\\Users\\${folder}`
        const currentHome = `${drive.toLowerCase()}:/users/${folder.toUpperCase()}/`
        for (const protectedRoot of [root, '//' + folder + '/share', '\\\\' + folder + '\\share']) {
            expect(isProtectedLocation(protectedRoot, homeDir)).toBe(true)
            expect(resolveBrowserTarget({ currentDir: protectedRoot, selectedPath: protectedRoot, homeDir })).toBeNull()
            expect(resolveBrowserTarget({ currentDir: currentHome, selectedPath: protectedRoot, homeDir })).toBeNull()
            expect(resolveBrowserTarget({ currentDir: protectedRoot, selectedPath: currentHome, homeDir })).toBe(currentHome)
        }
    })

    it.each([
        [DRIVES_VIEW, '"d:"', 'win32', 'd:\\'],
        ['/work', '"repo"', 'linux', '/work/"repo"'],
        ['/work//', ' Foo\\Bar ', 'linux', '/work/ Foo\\Bar '],
        ['/', '\\name', 'darwin', '/\\name'],
        ['D:/work', "'repo'", 'win32', "D:\\work\\'repo'"],
    ])('joins %s with entry %s', (currentDir, name, platform, expected) => {
        expect(entryPath(currentDir, name, platform)).toBe(expected)
    })

    it.each([
        ['D:\\', [], true, true, DRIVES_VIEW],
        ['D:', [], true, false, null],
        ['\\\\host\\share', [], true, true, null],
        ['//host/share/dir', [], true, true, '\\\\host\\share'],
        [DRIVES_VIEW, [], true, true, null],
        ['/', [], false, false, null],
        ['/work', ['/work'], false, false, null],
        ['D:/WORK/Repo', ['d:\\work'], true, true, 'D:\\WORK'],
        ['/worker/repo', ['/work'], false, false, null],
        ['/work/a/b/..', ['/work'], false, false, '/work'],
        ['/work/a/..', ['/work'], false, false, null],
        ['/work/Foo\\Bar/sub', ['/work'], false, false, '/work/Foo\\Bar'],
    ] as const)('computes the parent of %s within %j', (currentDir, workspaceRoots, isWindowsMachine, drivesViewSupported, expected) => {
        expect(computeParentPath({ currentDir, workspaceRoots, isWindowsMachine, drivesViewSupported })).toBe(expected)
    })

    it.each(seeds)('P9 keeps breadcrumbs and parent navigation inside the active root (seed %i)', (seed) => {
        const random = mulberry32(seed)
        const windows = random() < 0.5
        const prefix = windows ? 'D:/' : '/'
        const leaf = string(random, alphabet, int(random, 1, 16))
        const root = `${prefix}work`
        const roots = [`${root}er`, root]
        const currentDir = pick(random, [root, `${root}/./${leaf}`, `${root}/${leaf}/..`, `${root}/sub/../${leaf}`])
        const crumbs = computeBreadcrumbs(currentDir, roots)
        const parentFor = (dir: string) => computeParentPath({
            currentDir: dir,
            workspaceRoots: roots,
            isWindowsMachine: windows,
            drivesViewSupported: true,
        })
        const parent = parentFor(currentDir)
        expect(crumbs[0]?.label).toBe('work')
        expect(crumbs.every((crumb) => isPathWithinRoot(crumb.path, root))).toBe(true)
        if (parent) expect(isPathWithinRoot(parent, root)).toBe(true)
        expect(parentFor(root)).toBeNull()
        expect(parentFor(`${root}er`)).toBeNull()
        expect(computeBreadcrumbs(`${root}er/${leaf}`, [root])).toEqual(computeBreadcrumbs(`${root}er/${leaf}`, []))
        expect(isPathWithinRoot(`${root}er/${leaf}`, root)).toBe(false)
    })

    it('ends breadcrumbs at the normalized workspace root and keeps all crumbs outside it', () => {
        expect(computeBreadcrumbs('/work/a/..', ['/work'])).toEqual([{ label: 'work', path: '/work' }])
        expect(computeBreadcrumbs('/worker/a/.', ['/work']).map(({ path }) => path)).toEqual(['/', '/worker', '/worker/a'])
        expect(isWithinWorkspaceRoots('/work/../worker/a', ['/work'])).toBe(false)
        expect(isWithinWorkspaceRoots('//HOST/share/project', ['\\\\host\\share'])).toBe(true)
    })

    it.each(['/work/Foo\\Bar/sub', '//work/Foo\\Bar/sub'])('keeps literal POSIX breadcrumb segments in %s', (path) => {
        expect(computeBreadcrumbs(path, [], 'linux')).toEqual([
            { label: '/', path: '/' },
            { label: 'work', path: '/work' },
            { label: 'Foo\\Bar', path: '/work/Foo\\Bar' },
            { label: 'sub', path: '/work/Foo\\Bar/sub' },
        ])
    })

    it.each([
        ['/work/repo-worktrees', [], true],
        ['/work/repo-worktrees', ['/work'], true],
        ['/worker/repo-worktrees', ['/work'], false],
        ['/work/repo-worktrees', ['/work/repo'], false],
        ['D:/WORK/repo-worktrees', ['d:\\work'], true],
    ] as const)('checks whether %s is allowed within %j', (path, roots, allowed) => {
        expect(isWorktreeLocationAllowed(path, roots)).toBe(allowed)
    })
})

describe('computeAutoCandidates', () => {
    const defaults = {
        recentPaths: ['/work/recent', '/worker/no'],
        recentProjectPaths: ['/work/recent/', '/work/project'],
        workspaceRoots: ['/work'],
        homeDir: '/home',
        isWindowsMachine: false,
    }

    it('only tries a route path when provided', () => {
        expect(computeAutoCandidates({ ...defaults, routeDirectory: '/route//repo/..' })).toEqual([{ path: '/route', explicit: true }])
    })

    it.each([
        [defaults, ['/work/recent', '/work/project', '/work']],
        [{ ...defaults, homeDir: '/work/sub/../home' }, ['/work/recent', '/work/project', '/work', '/work/home']],
        [{
            ...defaults,
            platform: 'linux',
            recentPaths: ['//work/repo', '//worker/outside'],
            recentProjectPaths: ['//work/project'],
            homeDir: '//work/home',
        }, ['/work/repo', '/work/project', '/work', '/work/home']],
        [{ ...defaults, workspaceRoots: [] }, ['/work/recent', '/worker/no', '/work/project', '/home', '/']],
        [{
            recentPaths: ['D:/Projects/./repo/'],
            recentProjectPaths: ['d:\\projects\\repo\\child\\..'],
            workspaceRoots: ['D:/Projects'],
            homeDir: 'D:/ProjectsElsewhere',
            isWindowsMachine: true,
        }, ['D:\\Projects\\repo', 'D:\\Projects']],
        [{
            recentPaths: ['D:\\Projects', 'd:/projects/'],
            recentProjectPaths: ['D:/Projects'],
            workspaceRoots: [],
            homeDir: 'D:/Users/User',
            isWindowsMachine: true,
        }, ['D:\\Projects', 'D:\\Users\\User', DRIVES_VIEW]],
    ] as const)('orders allowed automatic candidates and deduplicates path keys', (input, paths) => {
        expect(computeAutoCandidates(input)).toEqual(paths.map((path) => ({ path, explicit: false })))
    })
})

describe('personal folder', () => {
    it('starts in <root>\\shared\\<namespace>, then <root>\\<namespace>, before recent folders', () => {
        const candidates = computeAutoCandidates({
            recentPaths: ['D:\\AIRPal\\shared\\other-project'],
            recentProjectPaths: [],
            workspaceRoots: ['D:\\AIRPal'],
            homeDir: 'C:\\Users\\hapi_runner',
            isWindowsMachine: true,
            personalFolderName: 'adrian.muller',
        }).map((c) => c.path)
        expect(candidates).toEqual([
            'D:\\AIRPal\\shared\\adrian.muller',
            'D:\\AIRPal\\adrian.muller',
            'D:\\AIRPal\\shared\\other-project',
            'D:\\AIRPal',
        ])
    })

    it('handles a drive root and POSIX roots', () => {
        expect(personalFolderCandidates('alice', ['D:\\'], 'win32')).toEqual(['D:\\shared\\alice', 'D:\\alice'])
        expect(personalFolderCandidates('alice', ['/srv/work/'], 'linux')).toEqual(['/srv/work/shared/alice', '/srv/work/alice'])
    })

    it.each([null, '', '  ', '.', '..', 'a/b', 'a\\b', 'c:', 'x*'])('ignores %j', (name) => {
        expect(personalFolderCandidates(name, ['D:\\AIRPal'], 'win32')).toEqual([])
    })

    it('never overrides an explicit route directory and adds nothing without a namespace', () => {
        const base = { recentPaths: [], recentProjectPaths: [], workspaceRoots: ['/work'], homeDir: null, isWindowsMachine: false }
        expect(computeAutoCandidates({ ...base, personalFolderName: 'alice', routeDirectory: '/work/x' })).toEqual([{ path: '/work/x', explicit: true }])
        expect(computeAutoCandidates({ ...base, personalFolderName: null }).map((c) => c.path)).toEqual(['/work'])
    })
})

describe('computeSuggestionRows', () => {
    const defaults = {
        machineId: 'machine',
        currentDir: '/work',
        entries: [],
        completionState: { status: 'idle' },
        recentPaths: [],
        knownPaths: [],
        workspaceRoots: [],
        homeDir: '/home',
        platform: 'linux',
        showHidden: false,
        missingTypedPath: null,
    } satisfies Omit<Parameters<typeof computeSuggestionRows>[0], 'query'>

    it.each([
        ['quoted Windows paste', { query: '"D:\\Projects\\field-guide"', currentDir: null, platform: 'win32' }, 'verify', 'D:\\Projects\\field-guide'],
        ['confirmed missing', { query: '/missing/src', missingTypedPath: '/missing/src' }, 'create', '/missing/src'],
        ['missing parent', { query: '/missing/src', completionState: { status: 'error', parentDir: '/missing', error: 'ENOENT: missing' } }, 'create', '/missing/src'],
        ['listed directory', { query: '/work/src', entries: [directory('src')] }, 'use', '/work/src'],
        ['current directory with a successful empty listing', { query: '/work/repo', currentDir: '/work/repo' }, 'use', '/work/repo'],
        ['current directory after a listing error', { query: '/work/repo', currentDir: '/work/repo', dirError: 'ENOENT' }, 'verify', '/work/repo'],
        ['current directory with a placeholder listing', { query: '/work/repo', currentDir: '/work/repo', listingIsPlaceholder: true }, 'verify', '/work/repo'],
        ['current directory confirmed missing separately', { query: '/work/repo', currentDir: '/work/repo', dirError: 'ENOENT', missingTypedPath: '/work/repo' }, 'create', '/work/repo'],
        ['file path', { query: '/work/src', entries: [file('src')] }, undefined, undefined],
        ['cross-OS path', { query: 'D:\\Projects\\field-guide' }, undefined, undefined],
        ['unresolved tilde', { query: '~/Projects', homeDir: null }, undefined, undefined],
        ['expanded tilde', { query: '~/Projects' }, 'verify', '/home/Projects'],
        ['hidden path omitted by listing', { query: '/work/.cache' }, 'verify', '/work/.cache'],
        ['hidden path verified absent', { query: '/work/.cache', showHidden: true }, 'create', '/work/.cache'],
        ['outside root', { query: '/worker/src', workspaceRoots: ['/work'] }, undefined, undefined],
    ] satisfies Array<[string, Partial<Parameters<typeof computeSuggestionRows>[0]>, string | undefined, string | undefined]>)(
        'handles %s', (_, input, kind, path) => {
            const [row] = computeSuggestionRows({ ...defaults, ...input })
            expect(row?.kind).toBe(kind)
            expect(row?.path).toBe(path)
        }
    )

    it('keeps the modal rank order, deduplicates paths and caps rows at 12', () => {
        const rows = computeSuggestionRows({
            ...defaults,
            query: 'src',
            recentPaths: ['/work/src-old', '/worker/src', '/work/.hidden/src'],
            knownPaths: ['/work/some-src', '/work/src-old/'],
            workspaceRoots: ['/work'],
            entries: [directory('src', true), ...Array.from({ length: 15 }, (_, index) => directory(`src-${index}`))],
        })
        expect(rows).toHaveLength(12)
        expect(rows[0]).toEqual({
            key: '/work/src', kind: 'select', path: '/work/src', name: 'src',
            parentDisplay: '/work', isGitRepo: true,
        })
        expect(rows.slice(1).map(({ name }) => name)).toEqual(['src-old', ...Array.from({ length: 10 }, (_, index) => `src-${index}`)])
    })

    it('uses the exact literal POSIX path for a listed directory with a backslash', () => {
        expect(computeSuggestionRows({
            ...defaults,
            query: '/work/Foo\\Bar',
            entries: [directory('Foo\\Bar')],
        })[0]).toEqual({
            key: 'typed-path', kind: 'use', path: '/work/Foo\\Bar', name: 'Foo\\Bar', parentDisplay: '/work',
        })
    })

    it('omits the Git flag for a recent path without listing evidence', () => {
        const [row] = computeSuggestionRows({ ...defaults, currentDir: '/tmp', query: 'repo', recentPaths: ['/work/repo'] })
        expect(row).toMatchObject({ kind: 'select', path: '/work/repo' })
        expect(row).not.toHaveProperty('isGitRepo')
    })

    it.each([true, false])('keeps an explicit Git flag of %s from a matching entry', (isGitRepo) => {
        const input = { ...defaults, entries: [directory('repo', isGitRepo)], recentPaths: ['/work/repo'] }
        expect(computeSuggestionRows({ ...input, query: 'repo' })[0]).toMatchObject({ kind: 'select', isGitRepo })
        expect(computeSuggestionRows({ ...input, query: '/work/repo' })[0]).toMatchObject({ kind: 'use', isGitRepo })
    })

    it.each([{ dirError: 'Failed refresh' }, { listingIsPlaceholder: true }])(
        'ignores current entries while the listing is stale (%j)', (state) => {
            const input = { ...defaults, ...state, entries: [file('repo'), directory('repo-stale')] }
            expect(computeSuggestionRows({ ...input, query: '/work/repo' })).toMatchObject([
                { kind: 'verify', path: '/work/repo' },
            ])
            expect(computeSuggestionRows({ ...input, query: '/work/repo-stale' })).toMatchObject([
                { kind: 'verify', path: '/work/repo-stale' },
            ])
            expect(computeSuggestionRows({ ...input, query: 'repo', recentPaths: ['/work/repo'] })).toMatchObject([
                { kind: 'select', path: '/work/repo' },
            ])
        }
    )

    it('merges slash and backslash UNC suggestions by the cache key', () => {
        expect(computeSuggestionRows({
            ...defaults,
            platform: 'win32',
            query: 'repo',
            currentDir: '\\\\host\\share',
            recentPaths: ['//HOST/share/repo'],
            entries: [directory('repo', true)],
        })).toMatchObject([{ key: '//host/share/repo', kind: 'select', isGitRepo: true }])
    })

    it.each(seeds)('P3 excludes file and other entries from suggestions (seed %i)', (seed) => {
        const random = mulberry32(seed)
        const entries = Array.from({ length: 12 }, (_, index): MachineDirectoryEntry => ({
            name: `match-${index}`,
            type: pick(random, ['file', 'directory', 'other'] as const),
        }))
        const nonDirectories = entries.filter(({ type }) => type !== 'directory')
        const recentPaths = nonDirectories.map(({ name }) => '/work/' + name)
        const knownPaths = nonDirectories.map(({ name }) => '/work/./' + name)
        const rows = computeSuggestionRows({ ...defaults, query: 'match', entries, recentPaths, knownPaths })
        expect(rows.map(({ name }) => name)).toEqual(entries.filter(({ type }) => type === 'directory').map(({ name }) => name))
        const nonFolder = entries.find(({ type }) => type !== 'directory')
        if (nonFolder) {
            const query = `/work/${nonFolder.name}`
            const completionState = { status: 'loaded', parentDir: '/work', entries } as const
            const completionRows = computeSuggestionRows({ ...defaults, query, currentDir: '/', completionState, recentPaths, knownPaths })
            expect(completionRows.every(({ path }) => !recentPaths.includes(directoryCacheKey(path, 'linux')))).toBe(true)
        }
    })
})

describe('worktree preview', () => {
    it.each(seeds)('P5 matches the runner slug rule and is idempotent (seed %i)', (seed) => {
        const random = mulberry32(seed)
        const name = string(random, `${alphabet} Z-_:./ 漢字éK😀\t\n`, int(random, 0, 50))
        const trimmed = name.trim()
        const runnerSlug = trimmed ? trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') : ''
        const slug = toWorktreeSlug(name)
        expect(slug).toBe(runnerSlug)
        expect(toWorktreeSlug(slug)).toBe(slug)
        expect(slug).toMatch(/^([a-z0-9]+(-[a-z0-9]+)*)?$/)
    })

    it.each([
        ['D:/Projects/atlas-web', 'Hero Layout', 'win32', 'D:\\Projects\\atlas-web-worktrees', 'hero-layout', 'D:\\Projects\\atlas-web-worktrees\\hero-layout'],
        ['/work/repo/', '漢字', 'linux', '/work/repo-worktrees', '', '/work/repo-worktrees/MMDD-xxxx'],
        ['/work/repo/.', 'demo', 'linux', '/work/repo-worktrees', 'demo', '/work/repo-worktrees/demo'],
    ])('previews the worktree location for %s', (targetPath, name, platform, worktreesParent, slug, path) => {
        expect(worktreePreview({ targetPath, name, platform, agent: 'codex' })).toEqual({
            kind: 'sibling', slug, autoNamed: !slug, path, branch: `hapi-${slug || 'MMDD-xxxx'}`, worktreesParent,
        })
    })

    it('uses Cursor-managed placement', () => {
        expect(worktreePreview({ targetPath: '/work/repo', name: 'demo', agent: 'cursor' })).toEqual({ kind: 'cursor' })
    })
})
