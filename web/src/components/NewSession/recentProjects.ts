import { compareSessionsByOrderKeyDesc, CREATABLE_AGENT_FLAVORS, getSessionOrderKey } from '@hapi/protocol'
import { getMachineTitle } from '@/hooks/useMachineLabels'
import { machinePathKey } from '@/utils/path'
import type { Machine, SessionSummary } from '@/types/api'
import { directoryCacheKey } from './FolderBrowser/folderBrowserModel'
import type { AgentType } from './types'

export type ProjectFolder = { machineId: string; path: string }
export type RecentProject = ProjectFolder & { machineTitle: string; lastActiveAt: number | null }

function projectKey(machineId: string, path: string): string {
    return JSON.stringify([machineId, machinePathKey(path)])
}

function sessionProjectPath(session: SessionSummary): string | undefined {
    return session.metadata?.worktree?.basePath || session.metadata?.path
}

export function getProjectAgentFromSessions(
    sessions: readonly SessionSummary[],
    machineId: string,
    path: string,
    platform?: string
): AgentType | null {
    const pathKey = directoryCacheKey(path, platform)
    let newest: { agent: AgentType; createdAt: number; id: string } | null = null
    for (const session of sessions) {
        if (session.metadata?.machineId !== machineId) continue
        const projectPath = sessionProjectPath(session)
        const agent = session.metadata.flavor as AgentType
        if (projectPath === undefined || !CREATABLE_AGENT_FLAVORS.includes(agent)
            || directoryCacheKey(projectPath, platform) !== pathKey) continue

        const createdAt = session.createdAt ?? 0
        if (!newest || createdAt > newest.createdAt || (createdAt === newest.createdAt && session.id < newest.id)) {
            newest = { agent, createdAt, id: session.id }
        }
    }
    return newest?.agent ?? null
}

export function getRecentProjects(
    machines: Machine[],
    selectedMachineId: string | null,
    sessions: SessionSummary[],
    getRecentPaths: (machineId: string) => string[],
    unavailableHere: (path: string) => boolean,
    cap = 4
): RecentProject[] {
    const machinesById = new Map(machines.map((machine) => [machine.id, machine]))
    const byActivity = [...sessions].sort(compareSessionsByOrderKeyDesc)
    const lastActive = new Map<string, number>()
    for (const session of byActivity) {
        const machineId = session.metadata?.machineId
        const path = sessionProjectPath(session)
        if (!machineId || !path) continue
        const key = projectKey(machineId, path)
        if (!lastActive.has(key)) lastActive.set(key, getSessionOrderKey(session))
    }
    const recent: RecentProject[] = []
    const add = (machineId: string, path: string) => {
        const machine = machinesById.get(machineId)
        if (!machine || !path || recent.length >= cap) return
        if (machineId === selectedMachineId && unavailableHere(path)) return
        if (recent.some((folder) => folder.machineId === machineId && machinePathKey(folder.path) === machinePathKey(path))) return
        recent.push({
            machineId,
            path,
            machineTitle: getMachineTitle(machine),
            lastActiveAt: lastActive.get(projectKey(machineId, path)) ?? null,
        })
    }
    if (selectedMachineId) {
        for (const path of getRecentPaths(selectedMachineId)) add(selectedMachineId, path)
    }
    for (const onSelectedMachine of [true, false]) {
        for (const session of byActivity) {
            if (recent.length >= cap) return recent
            const machineId = session.metadata?.machineId
            const path = sessionProjectPath(session)
            if (machineId && path && (machineId === selectedMachineId) === onSelectedMachine) {
                add(machineId, path)
            }
        }
    }
    for (const machine of machines) {
        if (recent.length >= cap) break
        if (machine.id === selectedMachineId) continue
        for (const path of getRecentPaths(machine.id)) add(machine.id, path)
    }
    return recent
}
