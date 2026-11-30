import { compareSessionsByOrderKeyDesc } from '@hapi/protocol'
import { getMachineTitle } from '@/hooks/useMachineLabels'
import { machinePathKey } from '@/utils/path'
import type { Machine, SessionSummary } from '@/types/api'

export type ProjectFolder = { machineId: string; path: string }
type RecentProject = ProjectFolder & { machineTitle: string }

export function getRecentProjects(
    machines: Machine[],
    selectedMachineId: string | null,
    sessions: SessionSummary[],
    getRecentPaths: (machineId: string) => string[],
    unavailableHere: (path: string) => boolean
): RecentProject[] {
    const machinesById = new Map(machines.map((machine) => [machine.id, machine]))
    const byActivity = [...sessions].sort(compareSessionsByOrderKeyDesc)
    const recent: RecentProject[] = []
    const add = (machineId: string, path: string) => {
        const machine = machinesById.get(machineId)
        if (!machine || !path || recent.length === 4) return
        if (machineId === selectedMachineId && unavailableHere(path)) return
        if (recent.some((folder) => folder.machineId === machineId && machinePathKey(folder.path) === machinePathKey(path))) return
        recent.push({ machineId, path, machineTitle: getMachineTitle(machine) })
    }
    if (selectedMachineId) {
        for (const path of getRecentPaths(selectedMachineId)) add(selectedMachineId, path)
    }
    for (const onSelectedMachine of [true, false]) {
        for (const { metadata } of byActivity) {
            if (recent.length === 4) return recent
            if (metadata?.machineId && (metadata.machineId === selectedMachineId) === onSelectedMachine) {
                add(metadata.machineId, metadata.worktree?.basePath || metadata.path)
            }
        }
    }
    for (const machine of machines) {
        if (recent.length === 4) break
        if (machine.id === selectedMachineId) continue
        for (const path of getRecentPaths(machine.id)) add(machine.id, path)
    }
    return recent
}
