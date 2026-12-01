import { memo, type ReactNode } from 'react'
import type { Machine } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { formatAbsoluteDateTime, formatRelativeTime } from '@/lib/relativeTime'
import { getMachineTitle } from '@/hooks/useMachineLabels'
import { CheckIcon, ClockIcon, ComputerIcon, DriveIcon, FolderIcon, HomeIcon, RefreshIcon } from '@/components/icons'
import { getFriendlyFolderName } from '@/utils/path'
import { directoryCacheKey, isWithinWorkspaceRoots } from './folderBrowserModel'

export const MAX_SIDEBAR_RECENT = 8
export const HALF_SIDEBAR_RECENT = 4

export type RecentProject = { machineId: string; path: string; machineTitle: string; lastActiveAt: number | null }

export type FolderSidebarProps = {
    machines: readonly Machine[]
    machineId: string
    homeDir: string | null
    workspaceRoots: readonly string[]
    drives: ReadonlyArray<{ label: string; path: string }>
    recentProjects: readonly RecentProject[]
    currentDir: string | null
    platform?: string
    showHidden: boolean
    refreshing: boolean
    coarse?: boolean
    showMachines?: boolean
    recentLimit?: number
    onNavigate: (path: string) => void
    onOpenRecent: (machineId: string, path: string) => void
    onSelectMachine: (machineId: string) => void
    onToggleHidden: () => void
    onRefresh: () => void
}

function osLabel(machine: Machine): string {
    const platform = machine.metadata?.platform
    return platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform === 'linux' ? 'Linux' : platform ?? ''
}

function Section(props: { title: string; children: ReactNode }) {
    return (
        <div role="group" aria-label={props.title} className="pb-1">
            <div className="px-2.5 pb-1 pt-3 text-[11px] font-medium text-[var(--app-hint)]">{props.title}</div>
            {props.children}
        </div>
    )
}

function Item(props: {
    coarse?: boolean
    icon: ReactNode
    label: string
    trailing?: ReactNode
    trailingTitle?: string
    title?: string
    active?: boolean
    testId?: string
    onClick: () => void
}) {
    return (
        <button
            type="button"
            data-testid={props.testId}
            aria-current={props.active ? 'true' : undefined}
            onClick={props.onClick}
            title={props.title}
            className={`flex ${props.coarse ? 'h-11' : 'h-8'} w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]/40 ${
                props.active ? 'bg-[var(--app-link)]/10 font-medium text-[var(--app-fg)]' : 'text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)]'
            }`}
        >
            <span className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--app-hint)]">{props.icon}</span>
            <span className="min-w-0 flex-1 truncate">{props.label}</span>
            {props.trailing ? (
                <span className="max-w-[45%] shrink-0 truncate text-[11px] font-normal text-[var(--app-hint)]" title={props.trailingTitle}>
                    {props.trailing}
                </span>
            ) : null}
        </button>
    )
}

export const FolderSidebar = memo(function FolderSidebar(props: FolderSidebarProps) {
    const {
        machines, machineId, homeDir, workspaceRoots, drives, recentProjects, currentDir, platform,
        showHidden, refreshing, coarse = false, showMachines = true, recentLimit = MAX_SIDEBAR_RECENT, onNavigate, onOpenRecent, onSelectMachine, onToggleHidden, onRefresh,
    } = props
    const { t } = useTranslation()
    const currentKey = currentDir ? directoryCacheKey(currentDir, platform) : null
    const isCurrent = (path: string) => currentKey !== null && directoryCacheKey(path, platform) === currentKey
    const recent = recentProjects.filter((project) => {
        const roots = project.machineId === machineId
            ? workspaceRoots
            : machines.find((machine) => machine.id === project.machineId)?.metadata?.workspaceRoots ?? []
        return isWithinWorkspaceRoots(project.path, roots)
    }).slice(0, recentLimit)
    const showHome = Boolean(homeDir && isWithinWorkspaceRoots(homeDir, workspaceRoots))

    return (
        <div data-testid="folder-browser-sidebar" className="flex h-full min-h-0 flex-col">
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-2">
                {showMachines && machines.length > 1 ? (
                    <Section title={t('newSession.browser.computers')}>
                        {machines.map((machine) => (
                            <Item
                                coarse={coarse}
                                key={machine.id}
                                icon={<ComputerIcon className="h-4 w-4" />}
                                label={getMachineTitle(machine)}
                                active={machine.id === machineId}
                                trailing={machine.id === machineId
                                    ? <CheckIcon className="h-3.5 w-3.5 text-[var(--app-link)]" />
                                    : osLabel(machine)}
                                onClick={() => {
                                    if (machine.id !== machineId) onSelectMachine(machine.id)
                                }}
                            />
                        ))}
                    </Section>
                ) : null}
                {recent.length ? (
                    <Section title={t('newSession.recentProjects')}>
                        {recent.map((project) => {
                            const sameMachine = project.machineId === machineId
                            const when = project.lastActiveAt ? formatRelativeTime(project.lastActiveAt, t) : null
                            return (
                                <Item
                                    coarse={coarse}
                                    key={`${project.machineId}:${project.path}`}
                                    icon={<ClockIcon className="h-4 w-4" />}
                                    label={getFriendlyFolderName(project.path) || project.path}
                                    title={project.path}
                                    active={sameMachine && isCurrent(project.path)}
                                    trailing={sameMachine ? when : project.machineTitle}
                                    trailingTitle={sameMachine && project.lastActiveAt ? formatAbsoluteDateTime(project.lastActiveAt) ?? undefined : undefined}
                                    onClick={() => sameMachine ? onNavigate(project.path) : onOpenRecent(project.machineId, project.path)}
                                />
                            )
                        })}
                    </Section>
                ) : null}
                {showHome || workspaceRoots.length || drives.length ? (
                    <Section title={t('newSession.browser.places')}>
                        {showHome && homeDir ? (
                            <Item
                                coarse={coarse}
                                icon={<HomeIcon className="h-4 w-4" />}
                                label={t('newSession.shortcuts.home')}
                                title={homeDir}
                                trailing={<span className="font-mono">{homeDir}</span>}
                                active={isCurrent(homeDir)}
                                onClick={() => onNavigate(homeDir)}
                            />
                        ) : null}
                        {workspaceRoots.map((root) => (
                            <Item
                                coarse={coarse}
                                key={root}
                                icon={<FolderIcon className="h-4 w-4" />}
                                label={getFriendlyFolderName(root) || root}
                                title={root}
                                active={isCurrent(root)}
                                onClick={() => onNavigate(root)}
                            />
                        ))}
                        {workspaceRoots.length ? null : drives.map((drive) => (
                            <Item
                                coarse={coarse}
                                key={drive.path}
                                testId={`drive-shortcut-${drive.label}`}
                                icon={<DriveIcon className="h-4 w-4" />}
                                label={drive.label}
                                title={drive.path}
                                active={isCurrent(drive.path)}
                                onClick={() => onNavigate(drive.path)}
                            />
                        ))}
                    </Section>
                ) : null}
            </div>
            <div className={`flex ${coarse ? 'h-14' : 'h-10'} shrink-0 items-center gap-1 border-t border-[var(--app-divider)] px-2`}>
                <button
                    type="button"
                    role="switch"
                    aria-checked={showHidden}
                    onClick={onToggleHidden}
                    className={`flex ${coarse ? 'h-11' : 'h-7'} min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 text-left text-xs text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]/40`}
                >
                    <span
                        aria-hidden="true"
                        className={`relative h-3.5 w-6 shrink-0 rounded-full transition-colors duration-150 ${showHidden ? 'bg-[var(--app-link)]' : 'bg-[var(--app-hint)]/30'}`}
                    >
                        <span className={`absolute top-0.5 h-2.5 w-2.5 rounded-full bg-[var(--app-bg)] shadow-sm transition-[left] duration-150 motion-reduce:transition-none ${showHidden ? 'left-3' : 'left-0.5'}`} />
                    </span>
                    <span className="truncate">{t('newSession.showHiddenFolders')}</span>
                </button>
                <button
                    type="button"
                    onClick={onRefresh}
                    disabled={refreshing}
                    aria-label={t('browse.refresh')}
                    title={t('browse.refresh')}
                    className={`flex ${coarse ? 'h-11 w-11' : 'h-7 w-7'} shrink-0 items-center justify-center rounded-lg text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]/40 disabled:opacity-50`}
                >
                    <RefreshIcon className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin motion-reduce:animate-none' : ''}`} />
                </button>
            </div>
        </div>
    )
})
