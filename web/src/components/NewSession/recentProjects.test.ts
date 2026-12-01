import { describe, expect, it } from 'vitest'
import { int, mulberry32, pick } from '@/test/seededRandom'
import type { SessionSummary } from '@/types/api'
import { getProjectAgentFromSessions } from './recentProjects'

function session(
    id: string,
    machineId: string,
    path: string,
    flavor: string | undefined,
    createdAt?: number,
    basePath?: string
): SessionSummary {
    return {
        id,
        createdAt,
        activeAt: 1000,
        updatedAt: 1000,
        metadata: {
            machineId, path, flavor,
            ...(basePath === undefined ? {} : { worktree: { basePath, branch: 'feature', name: 'feature' } })
        }
    } as SessionSummary
}

describe('getProjectAgentFromSessions', () => {
    it('isolates history by machine and uses a worktree source path', () => {
        const sessions = [
            session('1', 'machine-1', '/repo-worktrees/feature', 'claude', 1, '/repo'),
            session('2', 'machine-2', '/repo', 'codex', 2)
        ]
        expect(getProjectAgentFromSessions(sessions, 'machine-1', '/repo')).toBe('claude')
        expect(getProjectAgentFromSessions(sessions, 'machine-1', '/repo-worktrees/feature')).toBeNull()
        expect(getProjectAgentFromSessions(sessions, 'machine-2', '/repo')).toBe('codex')
        expect(getProjectAgentFromSessions(sessions, 'machine-3', '/repo')).toBeNull()
    })

    it('orders by creation time then ascending id and ignores non-creatable flavors', () => {
        const sessions = [
            session('a', 'machine-1', '/repo', 'grok'),
            session('c', 'machine-1', '/repo', 'codex', 1),
            session('b', 'machine-1', '/repo', 'claude', 1),
            session('d', 'machine-1', '/repo', 'gemini', 2),
            session('e', 'machine-1', '/repo', 'unknown', 3)
        ]
        expect(getProjectAgentFromSessions(sessions, 'machine-1', '/repo')).toBe('claude')
        expect(getProjectAgentFromSessions([
            session('b', 'machine-1', '/repo', 'claude', 0),
            session('a', 'machine-1', '/repo', 'grok')
        ], 'machine-1', '/repo')).toBe('grok')
    })

    it('matches Windows case and separator variants', () => {
        const sessions = [session('a', 'machine-1', 'C:\\Work\\Field-Guide\\', 'codex')]
        expect(getProjectAgentFromSessions(sessions, 'machine-1', 'c:/WORK/field-guide', 'win32')).toBe('codex')
    })

    it('matches a reference implementation for 200 seeds of project histories and path spellings (P11, P8)', () => {
        const flavors = ['claude', 'codex', 'grok', 'gemini', 'unknown', undefined] as const
        const creatable = new Set<string | undefined>(['claude', 'codex', 'grok'])
        const machines = ['machine-1', 'machine-2'] as const
        const projects = ['field-guide', 'atlas', 'tools'] as const

        for (let seed = 1; seed <= 200; seed += 1) {
            const random = mulberry32(seed)
            const windows = pick(random, [true, false])
            const spellPath = (project: string) => {
                if (!windows) return `/work/${project}`
                const separator = pick(random, ['/', '\\'])
                const path = ['C:', 'Work', project].join(separator) + pick(random, ['', separator])
                return pick(random, [path, path.toLowerCase(), path.toUpperCase()])
            }
            const machineId = pick(random, machines)
            const project = pick(random, projects)
            const sessions = Array.from({ length: int(random, 0, 30) }, (_, index) => {
                const repo = pick(random, projects)
                const isWorktree = pick(random, [true, false])
                return {
                    repo,
                    summary: session(
                        String(index), pick(random, machines), spellPath(isWorktree ? `${repo}-feature` : repo),
                        pick(random, flavors), pick(random, [undefined, 0, 1, 2, 3]),
                        isWorktree ? spellPath(repo) : undefined
                    )
                }
            })
            const expected = sessions
                .filter(({ repo, summary }) => repo === project && summary.metadata?.machineId === machineId
                    && creatable.has(summary.metadata.flavor ?? undefined))
                .map(({ summary }) => summary)
                .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || a.id.localeCompare(b.id))[0]
                ?.metadata?.flavor ?? null

            expect(getProjectAgentFromSessions(
                sessions.map(({ summary }) => summary), machineId, spellPath(project), windows ? 'win32' : 'linux'
            ), `seed ${seed}`).toBe(expected)
        }
    })
})
