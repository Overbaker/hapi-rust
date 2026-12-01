import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useEffect, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { ApiError, type ApiClient } from '@/api/client'
import type { AgentAvailabilityEntry, ClaudeModelSummary, Machine, PiModelSummary, SessionSummary } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import type { FolderBrowserTarget } from './FolderBrowser/FolderBrowser'
import { saveNewSessionFormDraft } from './newSessionFormDraft'
import { int, mulberry32, pick } from '@/test/seededRandom'
import {
    loadPreferredLaunchSettings,
    loadProjectAgent,
    PROJECT_AGENTS_STORAGE_KEY,
    savePreferredAgent,
    savePreferredLaunchSettings,
    savePreferredYoloMode,
    saveProjectAgent
} from './preferences'

const mocks = vi.hoisted(() => ({
    spawnSession: vi.fn(),
    onSuccess: vi.fn(),
    notification: vi.fn(),
    checkPathsExists: vi.fn(),
    availableAgents: [
        'agy', 'claude', 'codex', 'dsh', 'copilot', 'cursor', 'grok', 'kimi', 'opencode', 'pi'
    ].map((agent) => ({ agent, available: true })) as AgentAvailabilityEntry[],
    codexModelsLoading: false,
    agyModelsLoading: false,
    agyModels: [{ modelId: 'gemini-3.6-flash-low', name: 'Gemini 3.6 Flash (Low)' }],
    dshModels: [] as Array<{ modelId: string; name?: string }>,
    dshModelsLoading: false,
    directoryExists: undefined as boolean | undefined,
    copilotModels: [] as Array<{ modelId: string; name?: string }>,
    copilotModelsLoading: false,
    kimiModels: [] as Array<{ modelId: string; name?: string; provider?: string }>,
    kimiModelsLoading: false,
    kimiModelsError: null as string | null,
    opencodeModels: [] as Array<{ modelId: string; name?: string }>,
    opencodeCurrentModelId: null as string | null,
    opencodeModelsLoading: false,
    opencodeModelsEnabled: false,
    opencodeVariants: null as Record<string, string[]> | null,
    opencodeVariantsLoading: false,
    opencodeVariantsEnabled: false,
    piDialogSelection: ['pi-native-1'] as string[],
    claudeDialogSelection: ['claude-native-1'] as string[],
    piModels: [] as PiModelSummary[],
    piModelsLoading: false,
    piModelsError: null as string | null,
    claudeModels: [] as ClaudeModelSummary[],
    nextModelValue: 'gpt-5.6-terra',
    refetchSessions: vi.fn(),
    addToast: vi.fn(),
    sessions: [] as SessionSummary[],
    recentPaths: [] as string[],
    recentByMachine: {} as Record<string, string[]>,
    directorySuggestions: [] as string[],
    sendMessage: vi.fn(),
    listMachineDirectory: vi.fn(),
    createMachineDirectory: vi.fn(),
    pathsChecked: [] as string[][],
    useRealBrowser: false,
    browserProps: null as null | {
        machineId: string | null
        targetPath: string
        routeDirectory?: string
        autoCandidates: { recentPaths: string[]; recentProjectPaths: string[] }
        recentProjects: Array<{ machineId: string; path: string; machineTitle: string; lastActiveAt: number | null }>
        knownPaths: readonly string[]
        disabled: boolean
        layout: 'half' | 'expanded'
        onLayoutChange: (layout: 'half' | 'expanded') => void
        onTargetChange: (target: FolderBrowserTarget | null, pending?: { machineId: string; path: string }) => void
        onMachineChange: (machineId: string, path?: string) => void
        mobileStartBar?: ReactNode
    },
    nextBrowserTarget: null as null | { machineId: string; path: string; isGitRepo: boolean | null },
    autoReportTarget: true,
    availabilityError: null as string | null,
    refetchAvailability: vi.fn()
}))

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key })
}))
vi.mock('@/lib/toast-context', () => ({
    useToast: () => ({ addToast: mocks.addToast })
}))
vi.mock('@/hooks/usePlatform', () => ({
    usePlatform: () => ({ haptic: { notification: mocks.notification } })
}))
vi.mock('@/hooks/mutations/useSpawnSession', async (importOriginal) => {
    const { useSpawnSession } = await importOriginal<typeof import('@/hooks/mutations/useSpawnSession')>()
    return {
        useSpawnSession: (api: ApiClient, options: Parameters<typeof useSpawnSession>[1]) => {
            const mutation = useSpawnSession(api, options)
            return typeof api.spawnSession === 'function' ? mutation : {
                spawnSession: mocks.spawnSession,
                isPending: false,
                error: null
            }
        }
    }
})
vi.mock('@/hooks/queries/useSessions', async (importOriginal) => {
    const original = await importOriginal<typeof import('@/hooks/queries/useSessions')>()
    return {
        useSessions: (api: ApiClient) => {
            const enabled = typeof api.getSessions === 'function'
            const live = original.useSessions(api, { enabled })
            return enabled ? live : { sessions: mocks.sessions, isLoading: false, refetch: mocks.refetchSessions }
        }
    }
})
vi.mock('@/hooks/useRecentPaths', () => ({
    useRecentPaths: () => ({
        getRecentPaths: (id: string | null) => (id && mocks.recentByMachine[id]) || mocks.recentPaths,
        addRecentPath: vi.fn(),
        getLastUsedMachineId: () => null,
        setLastUsedMachineId: vi.fn()
    })
}))
vi.mock('@/hooks/useMachinePathsExists', async (importOriginal) => {
    const { useMachinePathsExists } = await importOriginal<typeof import('@/hooks/useMachinePathsExists')>()
    return {
        useMachinePathsExists: (api: ApiClient, machineId: string | null, paths: string[]) => {
            mocks.pathsChecked.push(paths)
            const live = useMachinePathsExists(api, typeof api.checkMachinePathsExists === 'function' ? machineId : null, paths)
            return typeof api.checkMachinePathsExists === 'function' ? live : {
                pathExistence: { 'C:\\repo': mocks.directoryExists },
                outsideWorkspaceRoots: new Set<string>(),
                checkPathsExists: mocks.checkPathsExists
            }
        }
    }
})
vi.mock('@/hooks/queries/useAgentAvailability', () => ({
    // Mirror the real hook: no machineId → query disabled → empty agents, not loading.
    useAgentAvailability: (args: { machineId: string | null }) => ({
        agents: args.machineId ? mocks.availableAgents : [],
        isLoading: false,
        error: mocks.availabilityError,
        upgradeRequired: false,
        refetch: mocks.refetchAvailability
    })
}))
vi.mock('@/hooks/useDirectorySuggestions', () => ({
    useDirectorySuggestions: () => mocks.directorySuggestions
}))
vi.mock('@/hooks/queries/useCodexModels', () => ({
    useCodexModels: () => ({
        models: mocks.codexModelsLoading ? [] : [
            {
                id: 'gpt-5.6-sol',
                displayName: 'GPT-5.6 Sol',
                isDefault: true,
                serviceTiers: ['fast'],
                supportedReasoningEfforts: ['low', 'high', 'xhigh']
            },
            {
                id: 'gpt-5.6-terra',
                displayName: 'GPT-5.6 Terra',
                isDefault: false,
                supportedReasoningEfforts: ['low', 'high', 'max']
            }
        ],
        isLoading: mocks.codexModelsLoading,
        error: null
    })
}))
vi.mock('@/hooks/queries/useAgyModels', () => ({
    useAgyModels: () => ({
        availableModels: mocks.agyModels,
        currentModelId: null,
        isLoading: mocks.agyModelsLoading,
        error: null,
        refetch: vi.fn()
    })
}))
vi.mock('@/hooks/queries/useClaudeModels', () => ({
    useClaudeModels: () => ({ availableModels: mocks.claudeModels })
}))
vi.mock('@/hooks/queries/useDshModels', () => ({
    useDshModelsForMachine: () => ({
        availableModels: mocks.dshModels,
        currentModelId: null,
        isLoading: mocks.dshModelsLoading,
        error: null
    }),
    useDshModelsForSession: () => ({
        availableModels: mocks.dshModels,
        currentModelId: null,
        isLoading: mocks.dshModelsLoading,
        error: null
    })
}))
vi.mock('@/hooks/queries/useCursorModelsForMachine', () => ({
    useCursorModelsForMachine: () => ({
        availableModels: [],
        cliModelSkus: [],
        currentModelId: null,
        isLoading: false,
        error: null,
        refetch: vi.fn()
    })
}))
vi.mock('@/hooks/queries/useOpencodeModelsForCwd', () => ({
    useOpencodeModelsForCwd: ({ enabled }: { enabled: boolean }) => {
        mocks.opencodeModelsEnabled = enabled
        return {
            availableModels: mocks.opencodeModels,
            currentModelId: mocks.opencodeCurrentModelId,
            isLoading: mocks.opencodeModelsLoading,
            error: null,
            refetch: vi.fn()
        }
    }
}))
vi.mock('@/hooks/queries/useOpencodeModelVariants', () => ({
    useOpencodeModelVariants: (args: { enabled: boolean }) => {
        mocks.opencodeVariantsEnabled = args.enabled
        return {
            variants: mocks.opencodeVariants,
            isLoading: mocks.opencodeVariantsLoading,
            error: null
        }
    }
}))
vi.mock('@/hooks/queries/useGrokModelsForCwd', () => ({
    useGrokModelsForCwd: () => ({
        availableModels: [],
        currentModelId: null,
        autoPermissionModeSupported: null,
        isLoading: false,
        error: null
    })
}))
vi.mock('@/hooks/queries/useCopilotModelsForCwd', () => ({
    useCopilotModelsForCwd: () => ({
        availableModels: mocks.copilotModels,
        currentModelId: null,
        isLoading: mocks.copilotModelsLoading,
        error: null
    })
}))
vi.mock('@/hooks/queries/useKimiModelsForCwd', () => ({
    useKimiModelsForCwd: () => ({
        availableModels: mocks.kimiModels,
        currentModelId: null,
        isLoading: mocks.kimiModelsLoading,
        error: mocks.kimiModelsError
    })
}))
vi.mock('@/hooks/queries/usePiModelsForMachine', () => ({
    usePiModelsForMachine: () => ({
        availableModels: mocks.piModels,
        currentModelId: null,
        isLoading: mocks.piModelsLoading,
        error: mocks.piModelsError
    })
}))
vi.mock('../../utils/formatRunnerSpawnError', () => ({
    formatRunnerSpawnError: () => null
}))
vi.mock('@/components/CodexSessionSyncDialog', () => ({
    CodexSessionSyncDialog: (props: { isOpen: boolean; sessions: Array<{ id: string }>; onConfirm: (ids: string[]) => Promise<void> }) => props.isOpen ? (
        <>
            <button type="button" data-testid="select-codex-history" disabled={props.sessions.length === 0} onClick={() => void props.onConfirm([props.sessions[0]!.id])}>
                select codex history
            </button>
            <button type="button" data-testid="bulk-codex-history" disabled={props.sessions.length < 2} onClick={() => void props.onConfirm(props.sessions.map((session) => session.id))}>
                import all codex history
            </button>
        </>
    ) : null
}))
vi.mock('@/components/PiSessionImportDialog', () => ({
    PiSessionImportDialog: (props: { isOpen: boolean; sessions: Array<{ id: string }>; onClose: () => void; onConfirm: (ids: string[]) => Promise<void> }) => props.isOpen ? (
        <>
            <div data-testid="pi-session-ids">{props.sessions.map((session) => session.id).join(',')}</div>
            <button type="button" data-testid="close-pi-history" onClick={props.onClose}>close pi history</button>
            <button type="button" data-testid="select-pi-history" disabled={props.sessions.length === 0} onClick={() => void props.onConfirm(mocks.piDialogSelection)}>
                select pi history
            </button>
        </>
    ) : null
}))
vi.mock('@/components/ClaudeSessionImportDialog', () => ({
    ClaudeSessionImportDialog: (props: { isOpen: boolean; sessions: Array<{ id: string }>; onConfirm: (ids: string[]) => Promise<void> }) => props.isOpen ? (
        <button type="button" data-testid="select-claude-history" disabled={props.sessions.length === 0} onClick={() => void props.onConfirm(mocks.claudeDialogSelection)}>
            select claude history
        </button>
    ) : null
}))
vi.mock('./FolderBrowser/FolderBrowser', async (importOriginal) => {
    const { FolderBrowser } = await importOriginal<typeof import('./FolderBrowser/FolderBrowser')>()
    function MockFolderBrowser(props: NonNullable<typeof mocks.browserProps>) {
        mocks.browserProps = props
        // Like the real browser, report the opened folder once its listing loads.
        useEffect(() => {
            if (mocks.autoReportTarget && props.machineId && props.targetPath) {
                props.onTargetChange({ machineId: props.machineId, path: props.targetPath, isGitRepo: null, confirmedAt: Date.now() })
            }
        }, [])
        return (
            <div data-testid="folder-browser-mock" data-target={props.targetPath} data-layout={props.layout}>
                <div role="listbox" tabIndex={0} aria-label="folders" data-testid="browser-list" />
                <input aria-label="path" data-testid="browser-path-input" />
                <button
                    type="button"
                    data-testid="browser-pick"
                    onClick={() => props.onTargetChange(mocks.nextBrowserTarget && { ...mocks.nextBrowserTarget, confirmedAt: Date.now() })}
                >
                    pick
                </button>
                {props.layout === 'expanded' && window.matchMedia('(max-width: 639px)').matches ? (
                    <div data-testid="browser-overlay">{props.mobileStartBar}</div>
                ) : null}
            </div>
        )
    }
    return {
        FolderBrowser: (props: ComponentProps<typeof FolderBrowser>) =>
            mocks.useRealBrowser ? <FolderBrowser {...props} /> : <MockFolderBrowser {...props} />,
    }
})
vi.mock('./PermissionField', () => ({
    PermissionField: (props: {
        agent: string
        nativeValue: string
        yoloMode: boolean
        isDisabled: boolean
        onNativeChange: (mode: string) => void
        onYoloToggle: (value: boolean) => void
    }) => (
        <>
            <button type="button" data-testid="permission-mode" onClick={() => props.onNativeChange('yolo')}>
                {props.nativeValue}
            </button>
            <button type="button" data-testid="permission-mode-plan" onClick={() => props.onNativeChange('plan')}>
                {props.nativeValue}
            </button>
            <button type="button" data-testid="permission-mode-default" onClick={() => props.onNativeChange('default')}>
                {props.nativeValue}
            </button>
            <button type="button" data-testid="yolo-toggle" onClick={() => props.onYoloToggle(!props.yoloMode)}>
                {props.yoloMode ? 'yolo-on' : 'yolo-off'}
            </button>
        </>
    )
}))
vi.mock('./CopilotAgentModeSelector', () => ({ CopilotAgentModeSelector: () => null }))
vi.mock('./OpencodeModelSelector', () => ({
    OpencodeModelSelector: (props: { selectedModel: string | null | undefined; onModelChange: (model: string | null) => void }) => (
        <>
            <button type="button" data-testid="opencode-model-default" onClick={() => props.onModelChange(null)}>default</button>
            <button type="button" data-testid="opencode-model-pick" onClick={() => props.onModelChange('provider/model')}>pick</button>
            <div data-testid="opencode-model">{props.selectedModel ?? 'default'}</div>
        </>
    )
}))
vi.mock('./AgyModelSelector', () => ({
    AgyModelSelector: (props: { selectedModel: string | null; availableModels: Array<{ modelId: string; name?: string }>; onModelChange: (model: string | null) => void }) => (
        <>
        <select data-testid="agy-model-select" value={props.selectedModel ?? ''} onChange={(event) => props.onModelChange(event.target.value || null)}>
            <option value="">Default</option>
            {props.availableModels.map((model) => <option key={model.modelId} value={model.modelId}>{model.name}</option>)}
        </select>
        <button type="button" data-testid="agy-model" onClick={() => props.onModelChange('gemini-3.6-flash-low')}>
            {props.selectedModel ?? 'auto'}
        </button>
        </>
    )
}))
vi.mock('./EffortField', () => ({
    EffortField: (props: { effort: string; reasoningEffort: string; agyOptions?: Array<{ value: string; label: string }>; onEffortChange: (value: string) => void; opencodeVariantOptions?: string[] | null; onReasoningEffortChange: (v: string) => void }) => (
        <>
            <div data-testid="launch-effort">{props.effort}</div>
            {props.agyOptions?.length ? <select data-testid="agy-effort-options" value={props.effort} onChange={(event) => props.onEffortChange(event.target.value)}>
                <option value="auto">Default</option>
                {props.agyOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select> : null}
            <div data-testid="opencode-variants">{props.opencodeVariantOptions?.join(',') ?? 'static'}</div>
            <button type="button" data-testid="reasoning" onClick={() => props.onReasoningEffortChange('max')}>
                {props.reasoningEffort}
            </button>
        </>
    )
}))
vi.mock('./ModelSelector', () => ({
    ModelSelector: (props: {
        model: string
        options?: Array<{ value: string; label: string }>
        onModelChange: (model: string) => void
    }) => (
        <>
            <button type="button" data-testid="model" onClick={() => props.onModelChange(mocks.nextModelValue)}>
                {props.model}
            </button>
            <div data-testid="model-options">{props.options?.map((option) => option.label).join(',')}</div>
        </>
    )
}))
import { NewSession } from './index'

beforeEach(() => {
    mocks.autoReportTarget = true
    mocks.useRealBrowser = false
    mocks.availabilityError = null
    mocks.refetchAvailability.mockReset()
})

function mockMobileViewport(): () => void {
    const original = window.matchMedia
    window.matchMedia = ((query: string) => ({
        matches: query === '(max-width: 639px)',
        media: query,
        onchange: null,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() { return false }
    })) as typeof window.matchMedia
    return () => {
        window.matchMedia = original
    }
}

function openAgentModelPopover() {
    const trigger = screen.getByTestId('agent-model-trigger')
    if (trigger.getAttribute('aria-expanded') !== 'true') {
        fireEvent.click(trigger)
    }
}

function openAdvancedSettingsPopover() {
    const trigger = screen.getByTestId('advanced-settings-trigger')
    if (trigger.getAttribute('aria-expanded') !== 'true') {
        fireEvent.click(trigger)
    }
}

const machine = { id: 'machine-1' } as Machine
const api = {
    getHubSettings: vi.fn().mockResolvedValue({
        sessionSummaryContract: false,
        sessionSummaryInChat: false,
        // Neutral defaults so launch-preference tests control New Session via UI /
        // sticky localStorage (bypassPermissions here would seed YOLO and skew asserts).
        peerSpawnDefaults: {
            agent: 'claude',
            permissionMode: 'default',
            models: { claude: 'sonnet' }
        }
    }),
    sendMessage: mocks.sendMessage,
    listMachineDirectory: mocks.listMachineDirectory,
    createMachineDirectory: mocks.createMachineDirectory,
} as unknown as ApiClient

function renderWithQuery(
    ui: ReactElement,
    peerSpawnDefaults: Awaited<ReturnType<ApiClient['getHubSettings']>>['peerSpawnDefaults'] = {
        agent: 'claude',
        permissionMode: 'default',
        models: { claude: 'sonnet' }
    }
) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    // Pre-seed hub settings so useQuery is warm on first paint — a late resolve
    // re-runs the preferred-launch effect and can wipe an in-test model pick.
    client.setQueryData(queryKeys.hubSettings, {
        sessionSummaryContract: false,
        sessionSummaryInChat: false,
        peerSpawnDefaults
    })
    const wrap = (node: ReactElement) => (
        <QueryClientProvider client={client}>{node}</QueryClientProvider>
    )
    const result = render(wrap(ui))
    return {
        ...result,
        client,
        rerender: (node: ReactElement) => result.rerender(wrap(node))
    }
}

describe('NewSession launch preferences', () => {
    beforeEach(() => {
        localStorage.clear()
        sessionStorage.clear()
        mocks.spawnSession.mockReset()
        mocks.onSuccess.mockReset()
        mocks.notification.mockReset()
        mocks.checkPathsExists.mockReset()
        mocks.checkPathsExists.mockImplementation(async () => ({
            exists: { 'C:\\repo': mocks.directoryExists }
        }))
        mocks.availableAgents.splice(
            0,
            mocks.availableAgents.length,
            ...['agy', 'claude', 'codex', 'dsh', 'copilot', 'cursor', 'grok', 'kimi', 'opencode', 'pi']
                .map((agent) => ({ agent, available: true })) as AgentAvailabilityEntry[]
        )
        mocks.codexModelsLoading = false
        mocks.agyModelsLoading = false
        mocks.agyModels = [{ modelId: 'gemini-3.6-flash-low', name: 'Gemini 3.6 Flash (Low)' }]
        mocks.directoryExists = true
        mocks.copilotModels = []
        mocks.copilotModelsLoading = false
        mocks.kimiModels = []
        mocks.kimiModelsLoading = false
        mocks.kimiModelsError = null
        mocks.opencodeModels = [{ modelId: 'provider/current', name: 'Current' }]
        mocks.opencodeCurrentModelId = 'provider/current'
        mocks.opencodeModelsLoading = false
        mocks.opencodeVariants = null
        mocks.opencodeVariantsLoading = false
        mocks.opencodeVariantsEnabled = false
        mocks.piDialogSelection = ['pi-native-1']
        mocks.piModels = []
        mocks.piModelsLoading = false
        mocks.piModelsError = null
        mocks.claudeModels = []
        mocks.nextModelValue = 'gpt-5.6-terra'
        mocks.refetchSessions.mockReset()
        mocks.refetchSessions.mockResolvedValue(undefined)
        mocks.addToast.mockReset()
        mocks.sessions = []
        mocks.recentByMachine = {}
        mocks.recentPaths = []
        mocks.directorySuggestions = []
        mocks.sendMessage.mockReset()
        mocks.sendMessage.mockResolvedValue(undefined)
        mocks.listMachineDirectory.mockReset()
        mocks.listMachineDirectory.mockResolvedValue({ success: true, entries: [] })
        mocks.createMachineDirectory.mockReset()
        mocks.createMachineDirectory.mockImplementation(async (_id: string, path: string) => ({ success: true, path }))
        mocks.pathsChecked = []
        mocks.browserProps = null
        mocks.nextBrowserTarget = null
        savePreferredAgent('codex')
    })

    it('hides unavailable Agents and falls back to the first available Agent', async () => {
        savePreferredAgent('claude')
        mocks.availableAgents.splice(
            0,
            mocks.availableAgents.length,
            { agent: 'codex', available: true }
        )

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        await waitFor(() => expect(screen.getByDisplayValue('codex')).toBeChecked())
        expect(screen.queryByDisplayValue('claude')).not.toBeInTheDocument()
    })

    it('reveals unavailable Agents on demand and keeps them disabled', async () => {
        mocks.availableAgents.splice(
            0,
            mocks.availableAgents.length,
            { agent: 'claude', available: true },
            { agent: 'codex', available: true },
            { agent: 'agy', available: false, reason: 'not_found' }
        )

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        expect(screen.queryByDisplayValue('agy')).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'newSession.moreAgents' }))
        await waitFor(() => expect(screen.getByDisplayValue('agy')).toBeDisabled())
        expect(screen.getByDisplayValue('agy')).toHaveAccessibleName(/newSession\.agentUnavailableReason\.notFound/)
        expect(screen.getByDisplayValue('claude')).toBeEnabled()
        expect(screen.getByTestId('create')).toBeEnabled()
    })

    it('does not claim Agents are missing when no machine is connected', () => {
        renderWithQuery(
            <NewSession
                api={api}
                machines={[]}
                onSuccess={mocks.onSuccess}
            />
        )

        expect(screen.queryByText('newSession.noAvailableAgents')).not.toBeInTheDocument()
    })

    it('claims Agents are missing only after inspecting a connected machine', () => {
        mocks.availableAgents.splice(0, mocks.availableAgents.length)

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        expect(screen.getByText('newSession.noAvailableAgents')).toBeInTheDocument()
    })

    it('refuses a directory rejected by workspace-root validation', async () => {
        mocks.checkPathsExists.mockImplementation(async ([path]: string[]) => ({
            exists: { [path]: false },
            outsideWorkspaceRoots: [path]
        }))
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'unexpected' })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        act(() => mocks.browserProps!.onTargetChange({
            machineId: 'machine-1', path: 'C:\\repo', isGitRepo: false, confirmedAt: Date.now() - 15_001,
        }))
        expect(screen.getByTestId('create')).toBeEnabled()
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(screen.getByText('newSession.directoryOutsideWorkspaceRoots')).toBeInTheDocument())
        expect(mocks.spawnSession).not.toHaveBeenCalled()
    })

    it('restores the last successful model and reasoning effort for the machine and agent', async () => {
        savePreferredLaunchSettings('machine-1', 'codex', {
            model: 'gpt-5.6-sol',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'xhigh',
            permissionMode: 'safe-yolo'
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('model')).toHaveTextContent('gpt-5.6-sol')
        })
        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('reasoning')).toHaveTextContent('xhigh')
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('default')
        })
    })

    it('remembers fast mode after a successful Codex launch and restores it on the same machine', async () => {
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'fast-session' })
        const form = <NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />
        const first = renderWithQuery(form)
        openAdvancedSettingsPopover()
        const fast = await screen.findByRole('combobox', { name: 'newSession.fastMode' })
        expect(fast).toHaveValue('standard')
        fireEvent.change(fast, { target: { value: 'fast' } })
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({ serviceTier: 'fast' })))
        await waitFor(() => expect(loadPreferredLaunchSettings('machine-1', 'codex')?.serviceTier).toBe('fast'))
        first.unmount()
        renderWithQuery(form)
        openAdvancedSettingsPopover()
        await waitFor(() => expect(screen.getByRole('combobox', { name: 'newSession.fastMode' })).toHaveValue('fast'))
    })

    it('does not carry fast mode to an unsupported model', async () => {
        savePreferredLaunchSettings('machine-1', 'codex', {
            model: 'gpt-5.6-sol', cursorSelectedBase: 'auto', effort: 'auto',
            modelReasoningEffort: 'default', serviceTier: 'fast'
        })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)
        openAdvancedSettingsPopover()
        await waitFor(() => expect(screen.getByRole('combobox', { name: 'newSession.fastMode' })).toHaveValue('fast'))
        openAgentModelPopover()
        fireEvent.click(screen.getByTestId('model'))
        openAdvancedSettingsPopover()
        await waitFor(() => expect(screen.queryByRole('combobox', { name: 'newSession.fastMode' })).toBeNull())
        mocks.nextModelValue = 'gpt-5.6-sol'
        openAgentModelPopover()
        fireEvent.click(screen.getByTestId('model'))
        openAdvancedSettingsPopover()
        await waitFor(() => expect(screen.getByRole('combobox', { name: 'newSession.fastMode' })).toHaveValue('standard'))
    })

    it('preserves a remembered fast choice while the model catalog loads', async () => {
        mocks.codexModelsLoading = true
        savePreferredLaunchSettings('machine-1', 'codex', {
            model: 'gpt-5.6-sol', cursorSelectedBase: 'auto', effort: 'auto',
            modelReasoningEffort: 'default', serviceTier: 'fast'
        })
        const form = <NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />
        const view = renderWithQuery(form)
        await waitFor(() => expect(screen.getByTestId('create')).toBeDisabled())
        openAdvancedSettingsPopover()
        expect(screen.queryByRole('combobox', { name: 'newSession.fastMode' })).toBeNull()
        mocks.codexModelsLoading = false
        view.rerender(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)
        openAdvancedSettingsPopover()
        await waitFor(() => expect(screen.getByRole('combobox', { name: 'newSession.fastMode' })).toHaveValue('fast'))
    })

    it.each(['gpt-5.6-terra', 'auto'])('restores an explicit model pick of %s without launching', async (pickedModel) => {
        savePreferredLaunchSettings('machine-1', 'codex', {
            model: 'gpt-5.6-sol', cursorSelectedBase: 'auto', effort: 'auto',
            modelReasoningEffort: 'high', permissionMode: 'read-only'
        })
        const form = <NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/project" onSuccess={mocks.onSuccess} />
        const first = renderWithQuery(form)
        openAgentModelPopover()
        mocks.nextModelValue = pickedModel
        fireEvent.click(screen.getByTestId('model'))
        first.unmount()

        renderWithQuery(form)
        openAgentModelPopover()
        expect(screen.getByTestId('model')).toHaveTextContent(pickedModel)
        openAdvancedSettingsPopover()
        expect(screen.getByTestId('permission-mode')).toHaveTextContent('read-only')
        expect(screen.getByTestId('reasoning')).toHaveTextContent('high')
        expect(mocks.spawnSession).not.toHaveBeenCalled()
        expect(loadPreferredLaunchSettings('machine-2', 'codex')).toBeNull()
    })

    it('remembers an explicit standard choice and does not overwrite preferences on failed launch', async () => {
        savePreferredLaunchSettings('machine-1', 'codex', {
            model: 'gpt-5.6-sol', cursorSelectedBase: 'auto', effort: 'auto',
            modelReasoningEffort: 'default', serviceTier: 'fast'
        })
        mocks.spawnSession.mockResolvedValueOnce({ type: 'error', message: 'failed' })
            .mockResolvedValueOnce({ type: 'success', sessionId: 'standard-session' })
        const form = <NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />
        const first = renderWithQuery(form)
        openAdvancedSettingsPopover()
        const fast = await screen.findByRole('combobox', { name: 'newSession.fastMode' })
        await waitFor(() => expect(fast).toHaveValue('fast'))
        fireEvent.change(fast, { target: { value: 'standard' } })
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.spawnSession).toHaveBeenCalledTimes(1))
        expect(loadPreferredLaunchSettings('machine-1', 'codex')?.serviceTier).toBe('fast')
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(loadPreferredLaunchSettings('machine-1', 'codex')?.serviceTier).toBe('standard'))
        first.unmount()
        renderWithQuery(form)
        openAdvancedSettingsPopover()
        await waitFor(() => expect(screen.getByRole('combobox', { name: 'newSession.fastMode' })).toHaveValue('standard'))
    })

    it('does not migrate a legacy YOLO value owned by a non-Codex agent', async () => {
        savePreferredAgent('claude')
        savePreferredYoloMode(true)

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        fireEvent.click(screen.getByDisplayValue('codex'))

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('default')
        })
    })

    it('migrates a legacy YOLO value when Codex was the preferred agent', async () => {
        savePreferredAgent('codex')
        savePreferredYoloMode(true)

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('yolo')
        })
    })

    it('shows discovered Copilot models for the selected directory', async () => {
        mocks.copilotModels = [
            { modelId: 'gpt-5.6', name: 'GPT-5.6' },
            { modelId: 'auto', name: 'Auto' }
        ]

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        fireEvent.click(screen.getByLabelText('Copilot'))

        await waitFor(() => {
            expect(screen.getByTestId('model-options')).toHaveTextContent('Auto,GPT-5.6')
        })
    })

    it('disables creation while a remembered Copilot model is being validated', async () => {
        mocks.copilotModelsLoading = true
        savePreferredAgent('copilot')
        savePreferredLaunchSettings('machine-1', 'copilot', {
            model: 'gpt-5.6',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default'
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        await waitFor(() => expect(screen.getByTestId('create')).toBeDisabled())
    })

    it('shows dynamic Kimi models with Default for the selected directory', async () => {
        mocks.kimiModels = [
            { modelId: 'GLM-5.3-flash', name: 'thehive / GLM-5.3-flash', provider: 'thehive' },
            { modelId: 'deepseek-v4.1-flash', name: 'thehive / hive-deepseek', provider: 'thehive' },
            { modelId: 'hyper-glm-5.3-flash', name: 'charm-hyper / Hyper · GLM-5.3-Flash', provider: 'charm-hyper' },
            { modelId: 'openrouter-union-alpha', provider: 'openrouter' }
        ]

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory={'C:\\repo'}
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        fireEvent.click(screen.getByDisplayValue('kimi'))

        await waitFor(() => {
            expect(screen.getByTestId('model-options')).toHaveTextContent(
                'Default,thehive — thehive / GLM-5.3-flash,thehive — thehive / hive-deepseek,charm-hyper — charm-hyper / Hyper · GLM-5.3-Flash,openrouter — openrouter-union-alpha'
            )
        })
    })

    it('offers the machine Claude catalog and keeps a remembered model it no longer lists', async () => {
        mocks.claudeModels = [
            { value: 'default', displayName: 'Default (recommended)' },
            { value: 'opus', displayName: 'Opus 5.5' },
            { value: 'claude-opus-4-7', displayName: 'Opus 4.7' },
        ]
        savePreferredAgent('claude')
        savePreferredLaunchSettings('machine-1', 'claude', {
            model: 'claude-opus-4-1',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default'
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory={'C:\\repo'}
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('model')).toHaveTextContent('claude-opus-4-1')
        })
        expect(screen.getByTestId('model-options').textContent?.split(',').slice(0, 4)).toEqual([
            'Default',
            'claude-opus-4-1 (newSession.claudeModel.notListed)',
            'Opus 5.5',
            'Opus 4.7',
        ])
    })

    it('drops a launch effort the newly picked Claude model does not offer', async () => {
        mocks.claudeModels = [
            { value: 'opus', displayName: 'Opus 5.5', effortLevels: ['high', 'xhigh'] },
            { value: 'haiku', displayName: 'Haiku 4.5', effortLevels: [] },
        ]
        mocks.nextModelValue = 'haiku'
        savePreferredAgent('claude')
        savePreferredLaunchSettings('machine-1', 'claude', {
            model: 'opus',
            cursorSelectedBase: 'auto',
            effort: 'xhigh',
            modelReasoningEffort: 'default'
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory={'C:\\repo'}
                onSuccess={mocks.onSuccess}
            />
        )

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('launch-effort')).toHaveTextContent('xhigh')
        })
        openAgentModelPopover()
        fireEvent.click(screen.getByTestId('model'))

        await waitFor(() => {
            expect(screen.getByTestId('model')).toHaveTextContent('haiku')
        })
        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('launch-effort')).toHaveTextContent('auto')
        })
    })

    it('drops a remembered launch effort the remembered Claude model does not offer', async () => {
        mocks.claudeModels = [
            { value: 'haiku', displayName: 'Haiku 4.5', effortLevels: [] },
        ]
        savePreferredAgent('claude')
        savePreferredLaunchSettings('machine-1', 'claude', {
            model: 'haiku',
            cursorSelectedBase: 'auto',
            effort: 'high',
            modelReasoningEffort: 'default'
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory={'C:\\repo'}
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('model')).toHaveTextContent('haiku')
        })
        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('launch-effort')).toHaveTextContent('auto')
        })
    })

    it('restores a remembered Kimi alias instead of resetting it to Default', async () => {
        mocks.kimiModels = [
            { modelId: 'GLM-5.3-flash', provider: 'thehive' }
        ]
        savePreferredAgent('kimi')
        savePreferredLaunchSettings('machine-1', 'kimi', {
            model: 'GLM-5.3-flash',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default'
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory={'C:\\repo'}
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('model')).toHaveTextContent('GLM-5.3-flash')
            expect(screen.getByTestId('create')).toBeEnabled()
        })
    })

    it('resets a remembered Kimi alias that the dynamic catalog no longer lists', async () => {
        mocks.kimiModels = [
            { modelId: 'GLM-5.3-flash', provider: 'thehive' }
        ]
        savePreferredAgent('kimi')
        savePreferredLaunchSettings('machine-1', 'kimi', {
            model: 'retired-alias',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default'
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory={'C:\\repo'}
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('model')).toHaveTextContent('auto')
        })
        expect(screen.getByTestId('create')).toBeEnabled()
    })

    it.each([
        ['model', 'gpt-5.6-sol', 'default'],
        ['reasoning effort', 'auto', 'xhigh']
    ])('disables creation while a remembered dynamic %s is being validated', async (
        _setting,
        model,
        modelReasoningEffort
    ) => {
        mocks.codexModelsLoading = true
        savePreferredLaunchSettings('machine-1', 'codex', {
            model,
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        await waitFor(() => expect(screen.getByTestId('create')).toBeDisabled())
    })

    it.each([
        ['grok', {
            model: 'grok-4',
            cursorSelectedBase: 'auto',
            effort: 'high',
            modelReasoningEffort: 'default'
        }],
        ['opencode', {
            model: 'provider/model',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'high'
        }]
    ] as const)('disables creation while %s cwd existence is unresolved', async (
        agent,
        settings
    ) => {
        mocks.directoryExists = undefined
        mocks.autoReportTarget = false
        savePreferredAgent(agent)
        savePreferredLaunchSettings('machine-1', agent, settings)

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        await waitFor(() => expect(screen.getByTestId('create')).toBeDisabled())
    })

    it('remembers the model immediately and saves reasoning and permission after creation succeeds', async () => {
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'session-1' })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        expect(loadPreferredLaunchSettings('machine-1', 'codex')).toBeNull()
        openAgentModelPopover()
        fireEvent.click(screen.getByTestId('model'))
        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByTestId('reasoning'))
        fireEvent.click(screen.getByTestId('permission-mode'))
        expect(loadPreferredLaunchSettings('machine-1', 'codex')).toMatchObject({
            model: 'gpt-5.6-terra', modelReasoningEffort: 'default'
        })
        expect(loadPreferredLaunchSettings('machine-1', 'codex')?.permissionMode).toBeUndefined()
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'yolo' }))
        expect(loadPreferredLaunchSettings('machine-1', 'codex')).toEqual({
            model: 'gpt-5.6-terra',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'max',
            permissionMode: 'yolo'
        })
    })

    it('restores the AGY model from a browse-return draft', async () => {
        savePreferredAgent('agy')
        saveNewSessionFormDraft({
            agent: 'agy', model: 'gemini-3.6-flash-low', cursorSelectedBase: 'auto', machineId: 'machine-1',
            effort: 'auto', modelReasoningEffort: 'default', serviceTier: 'standard', collaborationMode: 'default',
            copilotAgentMode: 'interactive', yoloMode: false, nativePermissionMode: 'default',
            grokPermissionMode: 'default', sessionType: 'simple', worktreeName: ''
        })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)
        openAgentModelPopover()
        await waitFor(() => expect(screen.getByTestId('agy-model')).toHaveTextContent('gemini-3.6-flash-low'))
    })

    it('falls back to Default when a browse-return AGY model is no longer advertised', async () => {
        savePreferredAgent('agy')
        saveNewSessionFormDraft({
            agent: 'agy', model: 'removed-model', cursorSelectedBase: 'auto', machineId: 'machine-1',
            effort: 'auto', modelReasoningEffort: 'default', serviceTier: 'standard', collaborationMode: 'default',
            copilotAgentMode: 'interactive', yoloMode: false, nativePermissionMode: 'default',
            grokPermissionMode: 'default', sessionType: 'simple', worktreeName: ''
        })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)
        openAgentModelPopover()
        await waitFor(() => expect(screen.getByTestId('agy-model')).toHaveTextContent('auto'))
    })

    it('keeps an AGY model the user picked here when the machine catalog changes under the form', async () => {
        // The machine refreshes its catalog in the background, so the list can
        // change while the form is open. A model the user chose is theirs to
        // keep — unlike a restored one, which the two tests above drop.
        savePreferredAgent('agy')
        const view = renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)

        openAgentModelPopover()
        fireEvent.click(screen.getByTestId('agy-model'))
        await waitFor(() => expect(screen.getByTestId('agy-model')).toHaveTextContent('gemini-3.6-flash-low'))

        mocks.agyModels = [{ modelId: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' }]
        view.rerender(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)

        openAgentModelPopover()
        await waitFor(() => expect(screen.getByTestId('agy-model')).toHaveTextContent('gemini-3.6-flash-low'))
    })

    it('falls back to Default when a preferred AGY model is no longer advertised', async () => {
        savePreferredAgent('agy')
        savePreferredLaunchSettings('machine-1', 'agy', { model: 'removed-model', cursorSelectedBase: 'auto', effort: 'auto', modelReasoningEffort: 'default' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)
        openAgentModelPopover()
        await waitFor(() => expect(screen.getByTestId('agy-model')).toHaveTextContent('auto'))
    })

    it('blocks Create while a remembered AGY model is awaiting catalog validation', async () => {
        savePreferredAgent('agy')
        savePreferredLaunchSettings('machine-1', 'agy', { model: 'gemini-3.6-flash-low', cursorSelectedBase: 'auto', effort: 'auto', modelReasoningEffort: 'default' })
        mocks.agyModelsLoading = true
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)
        await waitFor(() => expect(screen.getByTestId('create')).toBeDisabled())
    })

    it('does not forward the global YOLO preference to managed DSH ACP', async () => {
        savePreferredAgent('dsh')
        savePreferredYoloMode(true)
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'dsh-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('dsh-session'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'dsh',
            yolo: undefined,
            permissionMode: undefined
        }))
    })

    it('shows machine DSH models and forwards the opaque tuple on create', async () => {
        savePreferredAgent('dsh')
        mocks.dshModels = [
            { modelId: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V41-Flash' },
            { modelId: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
        ]
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'dsh-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('model-options')).toHaveTextContent('DeepSeek-V4-Pro')
        })
        mocks.nextModelValue = '["deepseek-official","deepseek-v4-pro"]'
        fireEvent.click(screen.getByTestId('model'))
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('dsh-session'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'dsh',
            model: '["deepseek-official","deepseek-v4-pro"]',
            yolo: undefined
        }))
    })

    it('spawns DSH without a model when Default stays selected', async () => {
        savePreferredAgent('dsh')
        mocks.dshModels = [{ modelId: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V41-Flash' }]
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'dsh-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('model-options')).toHaveTextContent('DeepSeek-V41-Flash')
        })
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('dsh-session'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'dsh',
            model: undefined
        }))
    })

    it('restores a preferred DSH model that is still advertised and forwards it on create', async () => {
        savePreferredAgent('dsh')
        savePreferredLaunchSettings('machine-1', 'dsh', { model: '["deepseek-official","deepseek-flash"]', cursorSelectedBase: 'auto', effort: 'auto', modelReasoningEffort: 'default' })
        mocks.dshModels = [{ modelId: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V41-Flash' }]
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'dsh-session' })
        const view = renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        openAgentModelPopover()
        await waitFor(() => expect(screen.getByTestId('model')).toHaveTextContent('deepseek-flash'))

        // Remount: the remembered tuple must come back from the preferred
        // launch settings (not just the in-form draft) and survive the
        // catalog validation effect.
        view.unmount()
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)
        openAgentModelPopover()
        await waitFor(() => expect(screen.getByTestId('model')).toHaveTextContent('deepseek-flash'))

        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('dsh-session'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'dsh',
            model: '["deepseek-official","deepseek-flash"]',
            yolo: undefined
        }))
    })

    it('falls back to Default when a preferred DSH model is no longer advertised', async () => {
        savePreferredAgent('dsh')
        savePreferredLaunchSettings('machine-1', 'dsh', { model: '["deepseek-official","removed-model"]', cursorSelectedBase: 'auto', effort: 'auto', modelReasoningEffort: 'default' })
        mocks.dshModels = [{ modelId: '["deepseek-official","deepseek-flash"]', name: 'DeepSeek-V41-Flash' }]
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        openAgentModelPopover()
        await waitFor(() => expect(screen.getByTestId('model')).toHaveTextContent('auto'))
    })

    it('lets Claude create with a chosen permission mode instead of the global YOLO toggle', async () => {
        savePreferredAgent('claude')
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'claude-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByTestId('permission-mode-plan'))
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('claude-session'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'claude',
            yolo: undefined,
            permissionMode: 'plan'
        }))
    })

    it('does not carry a permission mode picked under another flavor into the Claude spawn payload', async () => {
        savePreferredAgent('codex')
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'claude-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        // Starts as codex; picking the mocked native-select button sets the
        // shared nativePermissionMode state to 'yolo', a value 'claude' does
        // not carry in its own permission catalog.
        openAgentModelPopover()
        await waitFor(() => expect(screen.getByDisplayValue('codex')).toBeChecked())
        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByTestId('permission-mode'))
        openAgentModelPopover()
        fireEvent.click(screen.getByDisplayValue('claude'))
        await waitFor(() => expect(screen.getByDisplayValue('claude')).toBeChecked())
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('claude-session'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'claude',
            permissionMode: 'default'
        }))
    })

    it('migrates a legacy YOLO value owned by Claude to bypassPermissions', async () => {
        savePreferredAgent('claude')
        savePreferredYoloMode(true)

        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('bypassPermissions')
        })
    })

    it('does not preselect bypassPermissions for Claude from a legacy YOLO value owned by another flavor', async () => {
        // hapi:newSession:yolo is a flavor-agnostic global key. The legacyYoloAgent
        // snapshot (captured once at mount, see index.tsx) is what stops a YOLO
        // toggle left on under cursor from silently preselecting bypassPermissions
        // the next time Claude is picked.
        savePreferredAgent('cursor')
        savePreferredYoloMode(true)

        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        openAgentModelPopover()
        await waitFor(() => expect(screen.getByDisplayValue('cursor')).toBeChecked())
        fireEvent.click(screen.getByDisplayValue('claude'))

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('default')
        })
    })

    it('keeps an explicit OpenCode Default selection instead of restoring a concrete model', async () => {
        savePreferredAgent('opencode')
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'opencode-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)
        // The catalog advertises a concrete default; the user picks Default.
        openAgentModelPopover()
        fireEvent.click(screen.getByTestId('opencode-model-default'))
        await waitFor(() => expect(screen.getByTestId('opencode-model')).toHaveTextContent('default'))
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('opencode-session'))
        // Spawn omits model and the explicit Default choice sticks.
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({ agent: 'opencode', model: undefined }))
        openAgentModelPopover()
        expect(screen.getByTestId('opencode-model')).toHaveTextContent('default')
    })

    it('uses the probed current model variants for an explicit OpenCode Default selection', async () => {
        savePreferredAgent('opencode')
        mocks.opencodeVariants = { 'provider/current': ['low', 'high'] }
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)

        openAgentModelPopover()
        fireEvent.click(screen.getByTestId('opencode-model-default'))
        openAdvancedSettingsPopover()
        await waitFor(() => expect(screen.getByTestId('opencode-variants')).toHaveTextContent('low,high'))
        expect(mocks.opencodeVariantsEnabled).toBe(true)
    })

    it('waits for OpenCode variants before launching a non-default effort', async () => {
        savePreferredAgent('opencode')
        mocks.opencodeVariantsLoading = true
        const view = renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByTestId('reasoning'))
        expect(screen.getByTestId('create')).toBeDisabled()

        mocks.opencodeVariantsLoading = false
        mocks.opencodeVariants = { 'provider/current': ['max'] }
        view.rerender(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
    })

    it.each(['agent-model-trigger', 'advanced-settings-trigger'])('starts OpenCode probes only when %s opens during default browsing', async (trigger) => {
        savePreferredAgent('opencode')
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/srv/one" onSuccess={mocks.onSuccess} />)
        act(() => mocks.browserProps!.onTargetChange({
            machineId: 'machine-1', path: '/srv/two', isGitRepo: false, confirmedAt: Date.now(),
        }))
        await act(async () => new Promise((resolve) => setTimeout(resolve, 275)))
        expect(screen.getByTestId('create')).toBeEnabled()
        expect(mocks.opencodeModelsEnabled).toBe(false)
        expect(mocks.opencodeVariantsEnabled).toBe(false)
        fireEvent.click(screen.getByTestId(trigger))
        expect(mocks.opencodeModelsEnabled).toBe(true)
        expect(mocks.opencodeVariantsEnabled).toBe(true)
        fireEvent.click(screen.getByTestId(trigger))
        expect(mocks.opencodeModelsEnabled).toBe(false)
        expect(mocks.opencodeVariantsEnabled).toBe(false)
    })

    it('does not probe OpenCode variants until the working directory is verified', () => {
        savePreferredAgent('opencode')
        mocks.directoryExists = undefined
        mocks.autoReportTarget = false
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)

        expect(mocks.opencodeVariantsEnabled).toBe(false)
    })

    it('restores a remembered OpenCode model when it is still advertised', async () => {
        savePreferredAgent('opencode')
        savePreferredLaunchSettings('machine-1', 'opencode', { model: 'provider/model', cursorSelectedBase: 'auto', effort: 'auto', modelReasoningEffort: 'high' })
        mocks.opencodeModels = [{ modelId: 'provider/model', name: 'Model' }]
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)
        openAgentModelPopover()
        await waitFor(() => expect(screen.getByTestId('opencode-model')).toHaveTextContent('provider/model'))
    })

    it('launches with the selected AGY model', async () => {
        savePreferredAgent('agy')
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'agy-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)
        openAgentModelPopover()
        fireEvent.click(screen.getByTestId('agy-model'))
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('agy-session'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({ agent: 'agy', model: 'gemini-3.6-flash-low' }))
        expect(loadPreferredLaunchSettings('machine-1', 'agy')?.model).toBe('gemini-3.6-flash-low')
    })

    it('launches and persists an AGY model family and effort independently', async () => {
        savePreferredAgent('agy')
        mocks.agyModels = [
            { modelId: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
            { modelId: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
            { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
        ]
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'agy-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)
        openAgentModelPopover()
        fireEvent.change(screen.getByTestId('agy-model-select'), { target: { value: 'gemini-4-argon' } })
        expect(screen.getByRole('option', { name: 'Gemini 4 Argon' })).toBeTruthy()
        expect(screen.queryByRole('option', { name: 'Gemini 4 Argon (High)' })).toBeNull()
        openAdvancedSettingsPopover()
        fireEvent.change(screen.getByTestId('agy-effort-options'), { target: { value: 'high' } })
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('agy-session'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({ model: 'gemini-4-argon', effort: 'high' }))
        expect(loadPreferredLaunchSettings('machine-1', 'agy')).toMatchObject({ model: 'gemini-4-argon', effort: 'high' })
    })

    it.each([
        ['gemini-4-argon-medium', 'auto', 'medium'],
        ['gemini-4-argon-medium', 'high', 'high'],
        ['gemini-4-argon', 'high', 'high'],
    ])('restores AGY %s with saved effort %s as %s and clears it for a fixed model', async (savedModel, savedEffort, expectedEffort) => {
        savePreferredAgent('agy')
        savePreferredLaunchSettings('machine-1', 'agy', { model: savedModel, cursorSelectedBase: 'auto', effort: savedEffort, modelReasoningEffort: 'default' })
        mocks.agyModels = [
            { modelId: 'gemini-4-argon-medium', name: 'Gemini 4 Argon (Medium)' },
            { modelId: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
            { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
        ]
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'agy-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)
        openAgentModelPopover()
        await waitFor(() => expect(screen.getByTestId('agy-model-select')).toHaveValue('gemini-4-argon'))
        openAdvancedSettingsPopover()
        expect(screen.getByTestId('agy-effort-options')).toHaveValue(expectedEffort)
        openAgentModelPopover()
        fireEvent.change(screen.getByTestId('agy-model-select'), { target: { value: 'gpt-oss-120b-medium' } })
        openAdvancedSettingsPopover()
        expect(screen.queryByTestId('agy-effort-options')).toBeNull()
        expect(screen.queryByTestId('launch-effort')).toBeNull()
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('agy-session'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-oss-120b-medium', effort: undefined }))
    })

    it('remembers an explicit AGY model even if launch fails', async () => {
        savePreferredAgent('agy')
        savePreferredLaunchSettings('machine-1', 'agy', { model: 'gemini-3.5-flash-low', cursorSelectedBase: 'auto', effort: 'auto', modelReasoningEffort: 'default' })
        mocks.agyModels = [
            { modelId: 'gemini-3.5-flash-low', name: 'Gemini 3.5 Flash (Low)' },
            { modelId: 'gemini-3.6-flash-low', name: 'Gemini 3.6 Flash (Low)' }
        ]
        mocks.spawnSession.mockResolvedValue({ type: 'error', message: 'spawn failed' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\repo" onSuccess={mocks.onSuccess} />)
        openAgentModelPopover()
        await waitFor(() => expect(screen.getByTestId('agy-model')).toHaveTextContent('gemini-3.5-flash-low'))
        fireEvent.click(screen.getByTestId('agy-model'))
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.notification).toHaveBeenCalledWith('error'))
        expect(loadPreferredLaunchSettings('machine-1', 'agy')?.model).toBe('gemini-3.6-flash-low')
    })

    it('spawns only once when Start is activated twice, with no check for a fresh listing', async () => {
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'session-1' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        const create = screen.getByTestId('create')
        fireEvent.click(create)
        fireEvent.click(create)

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
        expect(mocks.checkPathsExists).not.toHaveBeenCalled()
        expect(mocks.spawnSession).toHaveBeenCalledTimes(1)
    })

    it('imports the selected Pi history and resumes the canonical HAPI session', async () => {
        savePreferredAgent('pi')
        const piApi = {
            getPiSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                sessions: [{
                    id: 'pi-native-1',
                    title: 'Existing Pi session',
                    cwd: 'C:\\repo',
                    file: 'C:\\pi-native-1.jsonl',
                    modifiedAt: 1,
                    messageCount: 2
                }]
            }),
            importPiSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                results: [{ piSessionId: 'pi-native-1', hapiSessionId: 'hapi-imported-1', action: 'created', appended: 2 }]
            }),
            reopenSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'hapi-imported-1', resumed: true })
        } as unknown as ApiClient

        renderWithQuery(
            <NewSession
                api={piApi}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'piImport.inline.choose' }))
        await waitFor(() => expect(screen.getByTestId('select-pi-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('select-pi-history'))
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('hapi-imported-1'))
        expect(piApi.importPiSessions).toHaveBeenCalledWith({
            sessionIds: ['pi-native-1'],
            cwd: 'C:\\repo',
            machineId: 'machine-1'
        })
        expect(piApi.reopenSession).toHaveBeenCalledWith('hapi-imported-1')
        expect(mocks.spawnSession).not.toHaveBeenCalled()
        expect(mocks.sendMessage).not.toHaveBeenCalled()
    })

    it('imports the selected Claude history with the chosen launch settings before reopening it', async () => {
        savePreferredAgent('claude')
        savePreferredLaunchSettings('machine-1', 'claude', { model: 'sonnet', cursorSelectedBase: 'auto', effort: 'high', modelReasoningEffort: 'default' })
        const calls: string[] = []
        const claudeApi = {
            sendMessage: mocks.sendMessage,
            getClaudeSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                sessions: [{
                    id: 'claude-native-1',
                    title: 'Existing Claude session',
                    cwd: 'C:\\repo',
                    file: 'C:\\claude-native-1.jsonl',
                    modifiedAt: 1,
                    messageCount: 2
                }]
            }),
            importClaudeSessions: vi.fn().mockImplementation(async () => {
                calls.push('import')
                return {
                    success: true,
                    machineId: 'machine-1',
                    results: [{ claudeSessionId: 'claude-native-1', hapiSessionId: 'hapi-claude-1', action: 'created', appended: 2 }]
                }
            }),
            reopenSession: vi.fn().mockImplementation(async () => {
                calls.push('reopen')
                return { ok: true, sessionId: 'hapi-claude-1', resumed: true }
            })
        } as unknown as ApiClient

        renderWithQuery(
            <NewSession
                api={claudeApi}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByTestId('permission-mode-plan'))
        fireEvent.click(screen.getByRole('button', { name: 'claudeImport.inline.choose' }))
        await waitFor(() => expect(screen.getByTestId('select-claude-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('select-claude-history'))
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('hapi-claude-1'))
        expect(claudeApi.importClaudeSessions).toHaveBeenCalledWith({
            sessionIds: ['claude-native-1'],
            cwd: 'C:\\repo',
            machineId: 'machine-1',
            model: 'sonnet',
            effort: 'high',
            permissionMode: 'plan'
        })
        expect(calls).toEqual(['import', 'reopen'])
        expect(mocks.spawnSession).not.toHaveBeenCalled()
        expect(mocks.sendMessage).not.toHaveBeenCalled()
    })

    it('discards a stale Pi scan after switching machines', async () => {
        savePreferredAgent('pi')
        mocks.piDialogSelection = ['pi-machine-b']
        const machineA = { id: 'machine-a' } as Machine
        const machineB = { id: 'machine-b' } as Machine
        let resolveMachineA!: (value: Awaited<ReturnType<ApiClient['getPiSessions']>>) => void
        let resolveMachineB!: (value: Awaited<ReturnType<ApiClient['getPiSessions']>>) => void
        const machineAScan = new Promise<Awaited<ReturnType<ApiClient['getPiSessions']>>>((resolve) => {
            resolveMachineA = resolve
        })
        const machineBScan = new Promise<Awaited<ReturnType<ApiClient['getPiSessions']>>>((resolve) => {
            resolveMachineB = resolve
        })
        const piApi = {
            listMachineDirectory: vi.fn().mockResolvedValue({ success: true, entries: [] }),
            getPiSessions: vi.fn((_cwd: string | null, selectedMachineId: string) => (
                selectedMachineId === machineA.id ? machineAScan : machineBScan
            )),
            importPiSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: machineB.id,
                results: [{ piSessionId: 'pi-machine-b', hapiSessionId: 'hapi-machine-b', action: 'created', appended: 1 }]
            }),
            reopenSession: vi.fn().mockResolvedValue({ ok: true, sessionId: 'hapi-machine-b', resumed: true })
        } as unknown as ApiClient

        renderWithQuery(
            <NewSession
                api={piApi}
                machines={[machineA, machineB]}
                initialMachineId={machineA.id}
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'piImport.inline.choose' }))
        fireEvent.click(screen.getByTestId('close-pi-history'))
        act(() => mocks.browserProps!.onMachineChange(machineB.id, 'C:\\repo'))
        act(() => mocks.browserProps!.onTargetChange({ machineId: machineB.id, path: 'C:\\repo', isGitRepo: null, confirmedAt: Date.now() }))
        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'piImport.inline.choose' }))
        await act(async () => {
            resolveMachineB({
                success: true,
                machineId: machineB.id,
                sessions: [{ id: 'pi-machine-b', title: 'Machine B', cwd: 'C:\\repo', file: 'B.jsonl', modifiedAt: 2, messageCount: 1 }]
            })
            await machineBScan
        })
        await waitFor(() => expect(screen.getByTestId('pi-session-ids')).toHaveTextContent('pi-machine-b'))

        await act(async () => {
            resolveMachineA({
                success: true,
                machineId: machineA.id,
                sessions: [{ id: 'pi-machine-a', title: 'Machine A', cwd: 'C:\\repo', file: 'A.jsonl', modifiedAt: 1, messageCount: 1 }]
            })
            await machineAScan
        })
        expect(screen.getByTestId('pi-session-ids')).toHaveTextContent('pi-machine-b')
        expect(screen.getByTestId('pi-session-ids')).not.toHaveTextContent('pi-machine-a')

        fireEvent.click(screen.getByTestId('select-pi-history'))
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('hapi-machine-b'))
        expect(piApi.importPiSessions).toHaveBeenCalledWith({
            sessionIds: ['pi-machine-b'],
            cwd: 'C:\\repo',
            machineId: machineB.id
        })
    })

    it('refreshes successful Pi imports even when another batch item fails', async () => {
        savePreferredAgent('pi')
        mocks.piDialogSelection = ['pi-native-1', 'pi-native-2']
        const piApi = {
            getPiSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                sessions: [1, 2].map((index) => ({
                    id: `pi-native-${index}`,
                    title: `Pi ${index}`,
                    cwd: 'C:\\repo',
                    file: `C:\\pi-${index}.jsonl`,
                    modifiedAt: index,
                    messageCount: 1
                }))
            }),
            importPiSessions: vi.fn().mockResolvedValue({
                success: false,
                machineId: 'machine-1',
                results: [
                    { piSessionId: 'pi-native-1', hapiSessionId: 'hapi-1', action: 'created', appended: 1 },
                    { piSessionId: 'pi-native-2', hapiSessionId: 'hapi-2', error: { code: 'session_active', message: 'active' } }
                ]
            })
        } as unknown as ApiClient

        renderWithQuery(
            <NewSession
                api={piApi}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'piImport.inline.choose' }))
        await waitFor(() => expect(screen.getByTestId('select-pi-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('select-pi-history'))

        await waitFor(() => expect(mocks.refetchSessions).toHaveBeenCalled())
        expect(piApi.getPiSessions).toHaveBeenCalledTimes(2)
        expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({
            title: 'piImport.success.title',
            body: 'piImport.success.body'
        }))
        expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'piImport.failed.title' }))
    })

    it('shows the hub error text, not the raw HTTP envelope, when a Pi bulk import fails', async () => {
        savePreferredAgent('pi')
        mocks.piDialogSelection = ['pi-native-1', 'pi-native-2']
        const piApi = {
            getPiSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                sessions: [1, 2].map((index) => ({
                    id: `pi-native-${index}`,
                    title: `Pi ${index}`,
                    cwd: 'C:\\repo',
                    file: `C:\\pi-${index}.jsonl`,
                    modifiedAt: index,
                    messageCount: 1
                }))
            }),
            importPiSessions: vi.fn().mockRejectedValue(new ApiError(
                'HTTP 503 Service Unavailable: {"success":false,"error":"Runner is offline"}',
                503,
                undefined,
                '{"success":false,"error":"Runner is offline"}'
            ))
        } as unknown as ApiClient

        renderWithQuery(
            <NewSession
                api={piApi}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'piImport.inline.choose' }))
        await waitFor(() => expect(screen.getByTestId('select-pi-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('select-pi-history'))

        await waitFor(() => expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({
            title: 'piImport.failed.title',
            body: 'Runner is offline'
        })))
    })

    it('does not save changed reasoning effort when creation fails', async () => {
        mocks.spawnSession.mockResolvedValue({ type: 'error', message: 'spawn failed' })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        fireEvent.click(screen.getByTestId('model'))
        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByTestId('reasoning'))
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.notification).toHaveBeenCalledWith('error'))
        expect(mocks.onSuccess).not.toHaveBeenCalled()
        expect(loadPreferredLaunchSettings('machine-1', 'codex')?.modelReasoningEffort).toBe('default')
    })

    it('keeps the browse-return draft ahead of the saved launch preference', async () => {
        savePreferredAgent('claude')
        savePreferredLaunchSettings('machine-1', 'codex', {
            model: 'gpt-5.6-sol',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'xhigh'
        })
        saveNewSessionFormDraft({
            agent: 'codex',
            model: 'gpt-5.6-terra',
            cursorSelectedBase: 'auto',
            machineId: 'machine-1',
            effort: 'auto',
            modelReasoningEffort: 'max',
            serviceTier: 'standard',
            collaborationMode: 'default',
            copilotAgentMode: 'interactive',
            yoloMode: false,
            nativePermissionMode: 'default',
            grokPermissionMode: 'default',
            sessionType: 'simple',
            worktreeName: ''
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('model')).toHaveTextContent('gpt-5.6-terra')
        })
        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('reasoning')).toHaveTextContent('max')
        })
    })

    it('resets a restored Pi model that left the machine catalog', async () => {
        savePreferredAgent('pi')
        mocks.piModels = [
            { provider: 'openai-codex', modelId: 'gpt-5.6-sol' },
        ]
        savePreferredLaunchSettings('machine-1', 'pi', {
            model: 'openai-codex/stale-model',
            cursorSelectedBase: 'auto',
            effort: 'high',
            modelReasoningEffort: 'default',
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('model')).toHaveTextContent('auto')
        })
        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('launch-effort')).toHaveTextContent('auto')
        })
    })

    it('resets a restored effort the Default Pi selection cannot offer', async () => {
        savePreferredAgent('pi')
        mocks.piModels = [
            {
                provider: 'openai-codex',
                modelId: 'gpt-5.6-sol',
                reasoning: true,
                thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
            },
        ]
        // Default model (auto) renders the effort field without a map, which
        // hides xhigh — the restored hidden level must not survive into create.
        savePreferredLaunchSettings('machine-1', 'pi', {
            model: 'auto',
            cursorSelectedBase: 'auto',
            effort: 'xhigh',
            modelReasoningEffort: 'default',
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('launch-effort')).toHaveTextContent('auto')
        })
    })

    it('keeps a restored xhigh effort when the selected model map opts in', async () => {
        savePreferredAgent('pi')
        mocks.piModels = [
            {
                provider: 'openai-codex',
                modelId: 'gpt-5.6-sol',
                reasoning: true,
                thinkingLevelMap: { xhigh: 'xhigh', max: 'max' },
            },
        ]
        savePreferredLaunchSettings('machine-1', 'pi', {
            model: 'openai-codex/gpt-5.6-sol',
            cursorSelectedBase: 'auto',
            effort: 'xhigh',
            modelReasoningEffort: 'default',
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('model')).toHaveTextContent('openai-codex/gpt-5.6-sol')
        })
        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('launch-effort')).toHaveTextContent('xhigh')
        })
    })

    it('does not submit a hidden restored effort when Pi model discovery fails', async () => {
        savePreferredAgent('pi')
        // A failed catalog never resolves the restored model, so the effort
        // field renders with an undefined map and hides xhigh. Creation is not
        // blocked on error (only on loading), so the hidden level must have
        // been reconciled away rather than forwarded.
        mocks.piModels = []
        mocks.piModelsError = 'probe failed'
        savePreferredLaunchSettings('machine-1', 'pi', {
            model: 'openai-codex/gpt-5.6-sol',
            cursorSelectedBase: 'auto',
            effort: 'xhigh',
            modelReasoningEffort: 'default',
        })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('launch-effort')).toHaveTextContent('auto')
        })

        act(() => {
            mocks.spawnSession.mockImplementation(async () => ({ type: 'success', sessionId: 'session-1' }))
        })
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'pi',
            effort: undefined,
        }))
    })

    it('shows Pi machine models and thinking-level effort and forwards both on create', async () => {
        savePreferredAgent('pi')
        mocks.piModels = [
            { provider: 'openai-codex', modelId: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' },
            { provider: 'opencode-go', modelId: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
        ]

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        await waitFor(() => {
            // Provider-qualified options surfaced through the unified ModelSelector.
            expect(screen.getByTestId('model-options')).toHaveTextContent('GPT-5.6 Sol')
            expect(screen.getByTestId('model-options')).toHaveTextContent('DeepSeek V4 Pro')
        })

        // Select the second provider's model and a thinking level.
        act(() => {
            mocks.spawnSession.mockImplementation(async () => ({ type: 'success', sessionId: 'session-1' }))
        })
        mocks.nextModelValue = 'opencode-go/deepseek-v4-pro'
        fireEvent.click(screen.getByTestId('model'))
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'pi',
            model: 'opencode-go/deepseek-v4-pro',
        }))
    })

    it('seeds Codex hub defaults on a fresh browser before sticky keys are written', async () => {
        localStorage.clear()
        let resolveSettings!: (value: unknown) => void
        const deferred = new Promise((resolve) => {
            resolveSettings = resolve
        })
        const slowApi = {
            getHubSettings: vi.fn(() => deferred)
        } as unknown as ApiClient

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={slowApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        expect(screen.getByTestId('create')).toBeDisabled()

        await act(async () => {
            resolveSettings({
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: {
                    agent: 'codex',
                    permissionMode: 'read-only',
                    models: { codex: 'gpt-5' }
                }
            })
            await deferred
        })

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('read-only')
        })
        await waitFor(() => expect(screen.getByTestId('create')).not.toBeDisabled(), { timeout: 3000 })
    })

    it.each([
        { agent: 'codex', permissionMode: 'read-only', cached: true },
        { agent: 'codex', permissionMode: 'read-only', cached: false },
        { agent: 'claude', permissionMode: 'plan', cached: true },
        { agent: 'cursor', permissionMode: 'plan', cached: true }
    ] as const)(
        'preserves hub $agent/$permissionMode after cancel and remount (cached: $cached)',
        async ({ agent, permissionMode, cached }) => {
            localStorage.clear()
            const settings = {
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: { agent, permissionMode, models: {} }
            }
            const sharedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
            if (cached) sharedClient.setQueryData(queryKeys.hubSettings, settings)
            mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'session-1' })

            for (const reopen of [false, true]) {
                let resolveSettings!: (value: typeof settings) => void
                const deferred = new Promise<typeof settings>((resolve) => {
                    resolveSettings = resolve
                })
                const hubApi = {
                    getHubSettings: vi.fn(() => cached ? Promise.resolve(settings) : deferred)
                } as unknown as ApiClient
                const client = cached
                    ? sharedClient
                    : new QueryClient({ defaultOptions: { queries: { retry: false } } })
                const view = render(
                    <QueryClientProvider client={client}>
                        <NewSession
                            api={hubApi}
                            machines={[machine]}
                            initialMachineId="machine-1"
                            initialDirectory="C:\\repo"
                            onSuccess={mocks.onSuccess}
                        />
                    </QueryClientProvider>
                )
                if (!cached) {
                    expect(screen.getByTestId('create')).toBeDisabled()
                    await act(async () => {
                        resolveSettings(settings)
                        await deferred
                    })
                }
                openAgentModelPopover()
                await waitFor(() => {
                    expect(screen.getByDisplayValue(agent)).toBeChecked()
                })
                openAdvancedSettingsPopover()
                await waitFor(() => {
                    expect(screen.getByTestId('permission-mode')).toHaveTextContent(permissionMode)
                    expect(screen.getByTestId('create')).toBeEnabled()
                })
                if (!reopen) {
                    expect(mocks.spawnSession).not.toHaveBeenCalled()
                    expect(loadPreferredLaunchSettings('machine-1', agent)).toBeNull()
                    view.unmount()
                } else {
                    fireEvent.click(screen.getByTestId('create'))
                    await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
                    expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
                        agent,
                        permissionMode
                    }))
                }
            }
            expect(localStorage.getItem('hapi:newSession:yolo')).toBeNull()
        }
    )

    it('starts Antigravity on request-review and spawns it with the chosen mode', async () => {
        savePreferredAgent('agy')
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'agy-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)
        openAdvancedSettingsPopover()
        await waitFor(() => expect(screen.getByTestId('permission-mode')).toHaveTextContent('request-review'))

        fireEvent.click(screen.getByTestId('permission-mode-plan'))
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('agy-session'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'agy',
            permissionMode: 'plan',
            yolo: undefined
        }))
        expect(loadPreferredLaunchSettings('machine-1', 'agy')).toMatchObject({ permissionMode: 'plan' })
    })

    it.each([
        ['true', 'always-proceed'],
        ['false', 'request-review']
    ] as const)('carries a stored YOLO toggle (%s) into the Antigravity mode %s', async (stored, expected) => {
        savePreferredAgent('agy')
        localStorage.setItem('hapi:newSession:yolo', stored)
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'agy-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1" initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)
        openAdvancedSettingsPopover()
        await waitFor(() => expect(screen.getByTestId('permission-mode')).toHaveTextContent(expected))
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'agy',
            permissionMode: expected
        })))
    })

    it('keeps Create disabled while getHubSettings is pending', async () => {
        localStorage.clear()
        const deferred = new Promise(() => {})
        const slowApi = {
            getHubSettings: vi.fn(() => deferred)
        } as unknown as ApiClient

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={slowApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        expect(screen.getByTestId('create')).toBeDisabled()
        fireEvent.click(screen.getByTestId('create'))
        expect(mocks.spawnSession).not.toHaveBeenCalled()
    })

    it('keeps an explicit Default permission when hub settings resolve after the edit', async () => {
        localStorage.clear()
        let resolveSettings!: (value: unknown) => void
        const deferred = new Promise((resolve) => {
            resolveSettings = resolve
        })
        const slowApi = {
            getHubSettings: vi.fn(() => deferred)
        } as unknown as ApiClient

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={slowApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        // Explicit Default (same value as mount default) must still count as an edit.
        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByTestId('permission-mode-default'))
        expect(screen.getByTestId('permission-mode')).toHaveTextContent('default')

        await act(async () => {
            resolveSettings({
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: {
                    agent: 'claude',
                    permissionMode: 'bypassPermissions',
                    models: { claude: 'sonnet' }
                }
            })
            await deferred
        })

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('default')
        })
    })

    it('keeps Cursor Plan when hub settings resolve late with a different agent default', async () => {
        localStorage.clear()
        let resolveSettings!: (value: unknown) => void
        const deferred = new Promise((resolve) => {
            resolveSettings = resolve
        })
        const slowApi = {
            getHubSettings: vi.fn(() => deferred)
        } as unknown as ApiClient

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={slowApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        openAgentModelPopover()
        fireEvent.click(screen.getByDisplayValue('cursor'))
        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByTestId('permission-mode-plan'))
        expect(screen.getByTestId('permission-mode')).toHaveTextContent('plan')

        await act(async () => {
            resolveSettings({
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: {
                    agent: 'codex',
                    permissionMode: 'yolo',
                    models: { codex: 'gpt-5' }
                }
            })
            await deferred
        })

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('plan')
        })

        act(() => {
            mocks.spawnSession.mockImplementation(async () => ({ type: 'success', sessionId: 'session-1' }))
        })
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'cursor',
            permissionMode: 'plan'
        }))
    })

    it('seeds Grok Plan from delayed hub defaults after agent initialization', async () => {
        localStorage.clear()
        let resolveSettings!: (value: unknown) => void
        const deferred = new Promise((resolve) => {
            resolveSettings = resolve
        })
        const slowApi = {
            getHubSettings: vi.fn(() => deferred)
        } as unknown as ApiClient

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={slowApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        await act(async () => {
            resolveSettings({
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: {
                    agent: 'grok',
                    permissionMode: 'plan',
                    models: {}
                }
            })
            await deferred
        })

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('plan')
        })

        act(() => {
            mocks.spawnSession.mockImplementation(async () => ({ type: 'success', sessionId: 'session-1' }))
        })
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'grok',
            permissionMode: 'plan'
        }))
    })

    it('applies delayed hub permission with a sticky agent and no launch prefs', async () => {
        localStorage.clear()
        savePreferredAgent('codex')
        let resolveSettings!: (value: unknown) => void
        const deferred = new Promise((resolve) => {
            resolveSettings = resolve
        })
        const slowApi = {
            getHubSettings: vi.fn(() => deferred)
        } as unknown as ApiClient

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={slowApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        openAdvancedSettingsPopover()
        expect(screen.getByTestId('permission-mode')).toHaveTextContent('default')

        await act(async () => {
            resolveSettings({
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: {
                    agent: 'claude',
                    permissionMode: 'read-only',
                    models: { claude: 'sonnet' }
                }
            })
            await deferred
        })

        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('read-only')
        })
        openAgentModelPopover()
        expect(screen.getByDisplayValue('codex')).toBeChecked()
    })

    it.each(['untouched', 'default', 'concrete'] as const)(
        'seeds delayed DSH model defaults while preserving an %s selection',
        async (selection) => {
            savePreferredAgent('dsh')
            const hubModel = '["deepseek-official","deepseek-flash"]'
            const pickedModel = '["deepseek-official","deepseek-v4-pro"]'
            mocks.dshModels = [
                { modelId: hubModel, name: 'DeepSeek-V41-Flash' },
                { modelId: pickedModel, name: 'DeepSeek-V4-Pro' }
            ]
            mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'dsh-session' })
            let resolveSettings!: (value: unknown) => void
            const deferred = new Promise((resolve) => {
                resolveSettings = resolve
            })
            const slowApi = {
                getHubSettings: vi.fn(() => deferred)
            } as unknown as ApiClient
            const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
            render(
                <QueryClientProvider client={client}>
                    <NewSession
                        api={slowApi}
                        machines={[machine]}
                        initialMachineId="machine-1"
                        initialDirectory="C:\\repo"
                        onSuccess={mocks.onSuccess}
                    />
                </QueryClientProvider>
            )

            openAgentModelPopover()
            expect(screen.getByDisplayValue('dsh')).toBeChecked()
            expect(screen.getByTestId('model')).toHaveTextContent('auto')
            if (selection !== 'untouched') {
                mocks.nextModelValue = selection === 'default' ? 'auto' : pickedModel
                fireEvent.click(screen.getByTestId('model'))
                expect(screen.getByTestId('model')).toHaveTextContent(mocks.nextModelValue)
            }

            await act(async () => {
                resolveSettings({
                    sessionSummaryContract: false,
                    sessionSummaryInChat: false,
                    peerSpawnDefaults: {
                        agent: 'claude',
                        permissionMode: 'default',
                        models: { dsh: hubModel }
                    }
                })
                await deferred
            })

            const expectedModel = selection === 'untouched'
                ? hubModel
                : selection === 'concrete' ? pickedModel : undefined
            openAgentModelPopover()
            await waitFor(() => {
                expect(screen.getByDisplayValue('dsh')).toBeChecked()
                expect(screen.getByTestId('model')).toHaveTextContent(expectedModel ?? 'auto')
            })
            await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
            fireEvent.click(screen.getByTestId('create'))
            await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('dsh-session'))
            expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
                agent: 'dsh',
                model: expectedModel
            }))
        }
    )

    it('preserves a saved Default model over a cached hub model', async () => {
        localStorage.clear()
        savePreferredAgent('claude')
        savePreferredLaunchSettings('machine-1', 'claude', {
            model: 'auto',
            cursorSelectedBase: 'auto',
            effort: 'auto',
            modelReasoningEffort: 'default',
            permissionMode: 'default'
        })
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'session-1' })

        renderWithQuery(
            <NewSession
                api={api}
                machines={[machine]}
                initialMachineId="machine-1"
                initialDirectory="C:\\repo"
                onSuccess={mocks.onSuccess}
            />
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('model')).toHaveTextContent('auto')
        })
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'claude'
        }))
        expect(mocks.spawnSession.mock.calls[0]![0].model).toBeUndefined()
    })

    it('seeds OpenCode model state from hub when no launch preference exists', async () => {
        localStorage.clear()
        mocks.opencodeModels = [
            { modelId: 'provider/hub-model', name: 'Hub' },
            { modelId: 'provider/current', name: 'Current' }
        ]
        mocks.opencodeCurrentModelId = 'provider/current'
        const hubApi = {
            getHubSettings: vi.fn().mockResolvedValue({
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: {
                    agent: 'opencode',
                    permissionMode: 'default',
                    models: { opencode: 'provider/hub-model' }
                }
            })
        } as unknown as ApiClient

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        client.setQueryData(queryKeys.hubSettings, {
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            peerSpawnDefaults: {
                agent: 'opencode',
                permissionMode: 'default',
                models: { opencode: 'provider/hub-model' }
            }
        })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={hubApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('opencode-model')).toHaveTextContent('provider/hub-model')
        })
    })

    it('migrates Cursor YOLO=false over hub yolo into native Default', async () => {
        localStorage.clear()
        savePreferredAgent('cursor')
        savePreferredYoloMode(false)
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'session-1' })
        const hubApi = {
            getHubSettings: vi.fn().mockResolvedValue({
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: {
                    agent: 'cursor',
                    permissionMode: 'yolo',
                    models: {}
                }
            })
        } as unknown as ApiClient
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        client.setQueryData(queryKeys.hubSettings, {
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            peerSpawnDefaults: {
                agent: 'cursor',
                permissionMode: 'yolo',
                models: {}
            }
        })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={hubApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByDisplayValue('cursor')).toBeChecked()
        })
        openAdvancedSettingsPopover()
        await waitFor(() => {
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('default')
        })
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'cursor',
            permissionMode: 'default'
        }))
    })

    it('does not apply Cursor YOLO migration after switching agent before hub settings', async () => {
        localStorage.clear()
        savePreferredAgent('cursor')
        savePreferredYoloMode(true)
        let resolveSettings!: (value: unknown) => void
        const deferred = new Promise((resolve) => {
            resolveSettings = resolve
        })
        const slowApi = {
            getHubSettings: vi.fn(() => deferred)
        } as unknown as ApiClient

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={slowApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        openAgentModelPopover()
        fireEvent.click(screen.getByDisplayValue('codex'))
        await waitFor(() => expect(screen.getByDisplayValue('codex')).toBeChecked())
        openAdvancedSettingsPopover()
        expect(screen.getByTestId('permission-mode')).toHaveTextContent('default')

        await act(async () => {
            resolveSettings({
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: {
                    agent: 'codex',
                    permissionMode: 'read-only',
                    models: {}
                }
            })
            await deferred
        })

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByDisplayValue('codex')).toBeChecked()
        })
        openAdvancedSettingsPopover()
        await waitFor(() => {
            // Hub read-only — not Cursor sticky YOLO → yolo
            expect(screen.getByTestId('permission-mode')).toHaveTextContent('read-only')
        })
    })

    it('keeps an explicit Claude model when hub settings resolve late with Codex', async () => {
        localStorage.clear()
        let resolveSettings!: (value: unknown) => void
        const deferred = new Promise((resolve) => {
            resolveSettings = resolve
        })
        const slowApi = {
            getHubSettings: vi.fn(() => deferred)
        } as unknown as ApiClient
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'session-1' })

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={slowApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        openAgentModelPopover()
        expect(screen.getByDisplayValue('claude')).toBeChecked()
        fireEvent.click(screen.getByTestId('model'))
        expect(screen.getByTestId('model')).toHaveTextContent(mocks.nextModelValue)

        await act(async () => {
            resolveSettings({
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: {
                    agent: 'codex',
                    permissionMode: 'read-only',
                    models: { codex: 'gpt-5' }
                }
            })
            await deferred
        })

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByDisplayValue('claude')).toBeChecked()
            expect(screen.getByTestId('model')).toHaveTextContent(mocks.nextModelValue)
        })
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'claude',
            model: mocks.nextModelValue
        }))
    })

    it('keeps an explicit OpenCode Default when hub settings resolve late', async () => {
        localStorage.clear()
        mocks.opencodeModels = [
            { modelId: 'provider/hub-model', name: 'Hub' },
            { modelId: 'provider/current', name: 'Current' }
        ]
        mocks.opencodeCurrentModelId = 'provider/current'
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'session-1' })
        let resolveSettings!: (value: unknown) => void
        const deferred = new Promise((resolve) => {
            resolveSettings = resolve
        })
        const slowApi = {
            getHubSettings: vi.fn(() => deferred)
        } as unknown as ApiClient

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={slowApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        openAgentModelPopover()
        fireEvent.click(screen.getByDisplayValue('opencode'))
        fireEvent.click(screen.getByTestId('opencode-model-default'))
        expect(screen.getByTestId('opencode-model')).toHaveTextContent('default')

        await act(async () => {
            resolveSettings({
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: {
                    agent: 'opencode',
                    permissionMode: 'default',
                    models: { opencode: 'provider/hub-model' }
                }
            })
            await deferred
        })

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('opencode-model')).toHaveTextContent('default')
        })
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'opencode',
            model: undefined
        }))
    })

    it('seeds AGY spawn model from hub when no launch preference exists', async () => {
        localStorage.clear()
        mocks.agyModels = [
            { modelId: 'hub-agy-model', name: 'Hub AGY' },
            { modelId: 'gemini-3.6-flash-low', name: 'Gemini 3.6 Flash (Low)' }
        ]
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'session-1' })
        const hubApi = {
            getHubSettings: vi.fn().mockResolvedValue({
                sessionSummaryContract: false,
                sessionSummaryInChat: false,
                peerSpawnDefaults: {
                    agent: 'agy',
                    permissionMode: 'default',
                    models: { agy: 'hub-agy-model' }
                }
            })
        } as unknown as ApiClient

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        client.setQueryData(queryKeys.hubSettings, {
            sessionSummaryContract: false,
            sessionSummaryInChat: false,
            peerSpawnDefaults: {
                agent: 'agy',
                permissionMode: 'default',
                models: { agy: 'hub-agy-model' }
            }
        })
        render(
            <QueryClientProvider client={client}>
                <NewSession
                    api={hubApi}
                    machines={[machine]}
                    initialMachineId="machine-1"
                    initialDirectory="C:\\repo"
                    onSuccess={mocks.onSuccess}
                />
            </QueryClientProvider>
        )

        openAgentModelPopover()
        await waitFor(() => {
            expect(screen.getByTestId('agy-model')).toHaveTextContent('hub-agy-model')
        })
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('session-1'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'agy',
            model: 'hub-agy-model'
        }))
    })
})

describe('NewSession folder-first launch', () => {
    beforeEach(() => {
        localStorage.clear()
        sessionStorage.clear()
        mocks.spawnSession.mockReset()
        mocks.onSuccess.mockReset()
        mocks.notification.mockReset()
        mocks.checkPathsExists.mockReset()
        mocks.checkPathsExists.mockImplementation(async (paths: string[]) => ({
            exists: Object.fromEntries(paths.map((p) => [p, true])),
        }))
        mocks.availableAgents.splice(
            0,
            mocks.availableAgents.length,
            ...['claude', 'codex', 'grok'].map((agent) => ({ agent, available: true })) as AgentAvailabilityEntry[]
        )
        mocks.codexModelsLoading = false
        mocks.directoryExists = true
        mocks.sessions = []
        mocks.recentByMachine = {}
        mocks.recentPaths = []
        mocks.directorySuggestions = []
        mocks.nextModelValue = 'gpt-5.6-terra'
        mocks.sendMessage.mockReset()
        mocks.sendMessage.mockResolvedValue(undefined)
        mocks.listMachineDirectory.mockReset()
        mocks.listMachineDirectory.mockResolvedValue({ success: true, entries: [] })
        mocks.createMachineDirectory.mockReset()
        mocks.createMachineDirectory.mockImplementation(async (_id: string, path: string) => ({ success: true, path }))
        mocks.pathsChecked = []
        mocks.browserProps = null
        mocks.nextBrowserTarget = null
        savePreferredAgent('codex')
    })

    function pickTarget(path: string, isGitRepo: boolean | null = false, machineId = 'machine-1') {
        act(() => mocks.browserProps!.onTargetChange({ machineId, path, isGitRepo, confirmedAt: Date.now() }))
    }

    it('uses the last launched project Agent and its saved settings while preserving the global Agent', async () => {
        saveProjectAgent('machine-1', '/work/field-guide', 'claude')
        mocks.sessions = [{
            id: 'other-launch',
            createdAt: 5,
            metadata: { machineId: 'machine-1', path: '/work/field-guide', flavor: 'grok' }
        } as SessionSummary]
        mocks.claudeModels = [{ value: 'opus', displayName: 'Opus' }]
        savePreferredLaunchSettings('machine-1', 'claude', {
            model: 'opus', effort: 'high', permissionMode: 'plan'
        })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)

        pickTarget('/work/field-guide')
        expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent(/Claude\s*· Opus/)
        expect(screen.getByTestId('advanced-settings-trigger')).toHaveTextContent(
            'newSession.effort.high · newSession.permissionMode.plan'
        )
        expect(screen.getByTestId('launch-defaults-reuse')).toBeInTheDocument()
        expect(localStorage.getItem('hapi:newSession:agent')).toBe('codex')
    })

    it('keeps a manual Codex choice when switching to a project last launched with Claude', () => {
        savePreferredAgent('grok')
        saveProjectAgent('machine-1', '/work/field-guide', 'claude')
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)

        openAgentModelPopover()
        fireEvent.click(screen.getByDisplayValue('codex'))
        expect(localStorage.getItem('hapi:newSession:agent')).toBe('codex')

        vi.useFakeTimers()
        try {
            pickTarget('/work/field-guide')
            act(() => vi.advanceTimersByTime(250))
            expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent('Codex')
        } finally {
            vi.useRealTimers()
        }
    })

    it.each([
        { reason: 'an unavailable saved Agent and available session Agent', sessionAgent: 'grok', expected: 'Grok Build' },
        { reason: 'two unavailable project Agents', sessionAgent: 'pi', expected: 'Codex' },
        { reason: 'no history', sessionAgent: null, expected: 'Codex' }
    ])('uses the next available tier when a project has $reason', async ({ sessionAgent, expected }) => {
        saveProjectAgent('machine-1', '/work/field-guide', 'claude')
        if (sessionAgent) {
            saveProjectAgent('machine-1', '/work/other', 'cursor')
            mocks.sessions = [{
                id: 'other-launch',
                createdAt: 5,
                metadata: { machineId: 'machine-1', path: '/work/other', flavor: sessionAgent }
            } as SessionSummary]
        }
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)

        pickTarget('/work/field-guide')
        await waitFor(() => expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent('Claude'))
        pickTarget('/work/other')
        await waitFor(() => expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent(expected))
        expect(screen.getByTestId('launch-defaults-reuse')).toBeInTheDocument()
        expect(localStorage.getItem('hapi:newSession:agent')).toBe('codex')
    })

    it('recomputes the base Agent for each machine using the available global, Hub and first Agent tiers', async () => {
        const second = { id: 'machine-2' } as Machine
        const view = renderWithQuery(<NewSession api={api} machines={[machine, second]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)
        pickTarget('/work/base')
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent('Codex')

        mocks.availableAgents = [{ agent: 'claude', available: true }, { agent: 'grok', available: true }]
        pickTarget('/work/base', false, 'machine-2')
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent('Claude')

        mocks.availableAgents = [{ agent: 'grok', available: true }]
        view.rerender(<NewSession api={api} machines={[machine, second]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent('Grok Build')
    })

    it('launches immediately with the selected project Agent and saved settings', async () => {
        saveProjectAgent('machine-1', '/work/field-guide', 'claude')
        savePreferredLaunchSettings('machine-1', 'claude', { model: 'opus', permissionMode: 'plan' })
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'claude-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/work/start" onSuccess={mocks.onSuccess} />)

        pickTarget('/work/field-guide')
        expect(screen.getByTestId('create')).toBeEnabled()
        fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true })
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('claude-session'))
        expect(mocks.checkPathsExists).not.toHaveBeenCalled()
        expect(mocks.spawnSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            directory: '/work/field-guide', agent: 'claude', model: 'opus', permissionMode: 'plan'
        }))
    })

    it('keeps Start enabled when the same normalized target reports a Git update', () => {
        const winMachine = { id: 'machine-1', metadata: { platform: 'win32' } } as Machine
        renderWithQuery(<NewSession api={api} machines={[winMachine]} initialMachineId="machine-1"
            initialDirectory={'D:\\Project'} onSuccess={mocks.onSuccess} />)
        const create = screen.getByTestId('create')
        expect(create).toBeEnabled()
        const observer = new MutationObserver(() => {})
        observer.observe(create, { attributeFilter: ['disabled'] })
        pickTarget('d:\\PROJECT\\', true)
        expect(create).toBeEnabled()
        expect(observer.takeRecords()).toHaveLength(0)
        observer.disconnect()
    })

    it('uses a recent child listing when the parent confirmation has aged out', async () => {
        const path = '/srv/child'
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'child' })
        const { client } = renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory={path} onSuccess={mocks.onSuccess} />)
        act(() => mocks.browserProps!.onTargetChange({
            machineId: 'machine-1', path, isGitRepo: false, confirmedAt: Date.now() - 15_001,
        }))
        client.setQueryData(queryKeys.machineDirectory('machine-1', path, false), [])
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('child'))
        expect(mocks.checkPathsExists).not.toHaveBeenCalled()
    })

    it('unlocks a missing folder on browser interaction using the report received while locked', async () => {
        const winMachine = { id: 'machine-1', metadata: { platform: 'win32' } } as Machine
        const path = 'C:\\Work\\Project'
        const { client } = renderWithQuery(<NewSession api={api} machines={[winMachine]} initialMachineId="machine-1"
            initialDirectory={path} onSuccess={mocks.onSuccess} />)
        const visibleKey = queryKeys.machineDirectory('machine-1', 'c:/work/project', false)
        const hiddenKey = queryKeys.machineDirectory('machine-1', 'c:/work/project', true)
        const parentKey = queryKeys.machineDirectory('machine-1', 'c:/work', false)
        const otherKey = queryKeys.machineDirectory('machine-2', 'c:/work/project', false)
        for (const key of [visibleKey, hiddenKey, parentKey, otherKey]) client.setQueryData(key, [], { updatedAt: Date.now() - 15_001 })
        act(() => mocks.browserProps!.onTargetChange({
            machineId: 'machine-1', path, isGitRepo: false, confirmedAt: Date.now() - 15_001,
        }))
        mocks.checkPathsExists.mockResolvedValueOnce({ exists: { [path]: false } })

        fireEvent.click(screen.getByTestId('create'))
        await screen.findByText('newSession.browser.notFound')
        expect(screen.getByTestId('create')).toBeDisabled()
        expect(client.getQueryState(visibleKey)?.isInvalidated).toBe(true)
        expect(client.getQueryState(hiddenKey)?.isInvalidated).toBe(true)
        expect(client.getQueryState(parentKey)?.isInvalidated).toBe(true)
        expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false)
        fireEvent.click(screen.getByTestId('create'))
        expect(mocks.checkPathsExists).toHaveBeenCalledTimes(1)
        expect(mocks.spawnSession).not.toHaveBeenCalled()
        expect(mocks.createMachineDirectory).not.toHaveBeenCalled()

        pickTarget('C:\\Work')
        expect(screen.getByTestId('create')).toBeDisabled()
        expect(screen.getByText('newSession.browser.notFound')).toBeInTheDocument()

        const reportsBefore = mocks.browserProps!.targetPath
        fireEvent.pointerDown(screen.getByTestId('folder-browser-mock'))
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        expect(screen.queryByText('newSession.browser.notFound')).not.toBeInTheDocument()
        expect(reportsBefore).not.toBe('C:\\Work')
        expect(screen.getByTestId('folder-browser-mock')).toHaveAttribute('data-target', 'C:\\Work')

        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'parent-session' })
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            machineId: 'machine-1', directory: 'C:\\Work'
        })))
    })

    it('unlocks a missing folder on interaction and applies the next report when none arrived while locked', async () => {
        const path = '/srv/gone'
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory={path} onSuccess={mocks.onSuccess} />)
        act(() => mocks.browserProps!.onTargetChange({
            machineId: 'machine-1', path, isGitRepo: false, confirmedAt: Date.now() - 15_001,
        }))
        mocks.checkPathsExists.mockResolvedValueOnce({ exists: { [path]: false } })
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await screen.findByText('newSession.browser.notFound')

        fireEvent.keyDown(screen.getByTestId('browser-list'), { key: 'ArrowDown' })
        expect(screen.getByTestId('create')).toBeDisabled()
        pickTarget('/srv')
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        expect(screen.queryByText('newSession.browser.notFound')).not.toBeInTheDocument()
    })

    it.each([false, true])('handles pending sessions for a deep link with saved project Agent: %s', async (savedAgent) => {
        const path = '/work/field-guide'
        if (savedAgent) saveProjectAgent('machine-1', path, 'grok')
        let resolveSessions!: (response: Awaited<ReturnType<ApiClient['getSessions']>>) => void
        const sessionsResponse = new Promise<Awaited<ReturnType<ApiClient['getSessions']>>>((resolve) => {
            resolveSessions = resolve
        })
        const sessionApi = { ...api, getSessions: vi.fn(() => sessionsResponse) } as unknown as ApiClient
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'session-1' })
        renderWithQuery(<NewSession api={sessionApi} machines={[machine]} initialMachineId="machine-1"
            initialDirectory={path} onSuccess={mocks.onSuccess} />)

        await waitFor(() => expect(sessionApi.getSessions).toHaveBeenCalledOnce())
        const create = screen.getByTestId('create')
        if (savedAgent) {
            expect(create).toBeEnabled()
            expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent('Grok Build')
        } else {
            expect(create).toBeDisabled()
            fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true })
            expect(mocks.spawnSession).not.toHaveBeenCalled()
            expect(mocks.checkPathsExists).not.toHaveBeenCalled()
        }

        await act(async () => {
            resolveSessions({
                sessions: [{
                    id: 'last-launch',
                    createdAt: 1,
                    metadata: { machineId: 'machine-1', path, flavor: 'claude' }
                } as SessionSummary]
            })
            await sessionsResponse
        })
        await waitFor(() => expect(create).toBeEnabled())
        fireEvent.click(create)
        await waitFor(() => expect(mocks.spawnSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            agent: savedAgent ? 'grok' : 'claude', directory: path
        })))
    })

    it('writes the normalized project record and global Agent after a successful launch', async () => {
        const winMachine = { id: 'machine-1', metadata: { platform: 'win32' } } as Machine
        mocks.sessions = [{
            id: 'previous-launch',
            createdAt: 1,
            metadata: { machineId: 'machine-1', path: 'C:\\work\\field-guide', flavor: 'claude' }
        } as SessionSummary]
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'claude-session' })
        renderWithQuery(<NewSession api={api} machines={[winMachine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)

        pickTarget('C:/Work/Field-Guide')
        await waitFor(() => expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent('Claude'))
        expect(localStorage.getItem(PROJECT_AGENTS_STORAGE_KEY)).toBeNull()
        expect(localStorage.getItem('hapi:newSession:agent')).toBe('codex')
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('claude-session'))
        expect(loadProjectAgent('machine-1', 'c:/work/field-guide')).toBe('claude')
        expect(localStorage.getItem('hapi:newSession:agent')).toBe('claude')
    })

    it('restores Grok Plan after a successful launch on a YOLO Hub', async () => {
        const defaults = { agent: 'grok', permissionMode: 'bypassPermissions', models: {} } as const
        savePreferredAgent('grok')
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'grok-session' })
        const form = <NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/work/grok" onSuccess={mocks.onSuccess} />
        const view = renderWithQuery(form, defaults)
        openAdvancedSettingsPopover()
        expect(screen.getByTestId('permission-mode')).toHaveTextContent('bypassPermissions')
        fireEvent.click(screen.getByTestId('permission-mode-plan'))
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('grok-session'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({ agent: 'grok', permissionMode: 'plan' }))
        expect(loadPreferredLaunchSettings('machine-1', 'grok')?.permissionMode).toBe('plan')
        view.unmount()

        renderWithQuery(form, defaults)
        openAdvancedSettingsPopover()
        expect(screen.getByTestId('permission-mode')).toHaveTextContent('plan')
    })

    it('renders the folder-first page without any task input (P1)', () => {
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/srv/repo" onSuccess={mocks.onSuccess} />)

        expect(screen.getByRole('heading', { name: 'newSession.heroTitle' })).toBeInTheDocument()
        expect(screen.getByText('newSession.heroLead')).toBeInTheDocument()
        expect(document.querySelector('textarea')).toBeNull()
        expect(screen.queryByTestId('initial-prompt-input')).not.toBeInTheDocument()
        expect(screen.getByTestId('folder-browser-mock')).toHaveAttribute('data-target', '/srv/repo')
        expect(mocks.browserProps!.routeDirectory).toBe('/srv/repo')
    })

    it.each(['codex', 'claude', 'grok'] as const)('opens a blank %s session and never sends a message (P1)', async (agent) => {
        savePreferredAgent(agent)
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: `${agent}-session` })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)

        expect(screen.getByTestId('create')).toBeDisabled()
        pickTarget('/home/me/project')
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith(`${agent}-session`))
        expect(mocks.spawnSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            agent, machineId: 'machine-1', directory: '/home/me/project', sessionType: 'simple'
        }))
        expect(mocks.sendMessage).not.toHaveBeenCalled()
    })

    it('starts on another machine with its own saved settings after switching (P1)', async () => {
        const second = { id: 'machine-2', metadata: { displayName: 'Work PC' } } as Machine
        savePreferredLaunchSettings('machine-2', 'codex', {
            model: 'gpt-5.6-terra', effort: 'auto', modelReasoningEffort: 'high',
            cursorSelectedBase: 'auto', permissionMode: 'read-only'
        })
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'second-machine-session' })
        renderWithQuery(<NewSession api={api} machines={[machine, second]} initialMachineId="machine-1"
            initialDirectory="/home/project" onSuccess={mocks.onSuccess} />)

        act(() => mocks.browserProps!.onMachineChange('machine-2'))
        expect(mocks.browserProps!.machineId).toBe('machine-2')
        expect(screen.getByTestId('create')).toBeDisabled()
        pickTarget('D:/work/project', false, 'machine-2')
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('second-machine-session'))
        expect(mocks.spawnSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            machineId: 'machine-2', directory: 'D:/work/project', model: 'gpt-5.6-terra',
            modelReasoningEffort: 'high', permissionMode: 'read-only'
        }))
        expect(mocks.sendMessage).not.toHaveBeenCalled()
    })

    it('disables Start but keeps the folder while the browser has no target', () => {
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory={'C:\\repo'} onSuccess={mocks.onSuccess} />)
        expect(screen.getByTestId('create')).toBeEnabled()
        act(() => mocks.browserProps!.onTargetChange(null))
        expect(screen.getByTestId('folder-browser-mock')).toHaveAttribute('data-target', 'C:\\repo')
        expect(screen.getByTestId('create')).toBeDisabled()
        pickTarget('C:\\repo')
        expect(screen.getByTestId('create')).toBeEnabled()
    })

    it('keeps a Codex history selection while the browser reloads the same Windows folder', async () => {
        const winMachine = { id: 'machine-1', metadata: { platform: 'win32' } } as Machine
        saveProjectAgent('machine-1', 'd:/proj/x', 'claude')
        const codexApi = {
            getHubSettings: api.getHubSettings,
            listMachineDirectory: mocks.listMachineDirectory,
            getCodexSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                sessions: [{ id: 'codex-native-1', title: 'Old task', cwd: 'D:\\Proj\\x\\', file: 'D:\\c.jsonl', modifiedAt: 1 }]
            }),
            syncCodexSession: vi.fn().mockResolvedValue({ success: true, hapiSessionIds: ['hapi-codex-1'] }),
            resumeSession: vi.fn().mockResolvedValue('hapi-codex-1')
        } as unknown as ApiClient
        renderWithQuery(<NewSession api={codexApi} machines={[winMachine]} initialMachineId="machine-1"
            initialDirectory={'C:\\start'} onSuccess={mocks.onSuccess} />)

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'codexSync.newSessionInline.choose' }))
        await waitFor(() => expect(screen.getByTestId('select-codex-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('select-codex-history'))
        expect(screen.getByTestId('folder-browser-mock')).toHaveAttribute('data-target', 'D:\\Proj\\x\\')

        act(() => mocks.browserProps!.onTargetChange(null, { machineId: 'machine-1', path: 'd:\\proj\\x' }))
        expect(screen.getByTestId('create')).toBeDisabled()
        expect(screen.getByTestId('folder-browser-mock')).toHaveAttribute('data-target', 'D:\\Proj\\x\\')
        pickTarget('d:\\proj\\x')
        expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent('Codex')
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('hapi-codex-1'))
        expect(codexApi.syncCodexSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            sessionIds: ['codex-native-1'], cwd: 'D:\\Proj\\x\\', machineId: 'machine-1'
        }))
        expect(mocks.checkPathsExists).toHaveBeenCalledExactlyOnceWith(['D:\\Proj\\x\\'])
        expect(mocks.spawnSession).not.toHaveBeenCalled()
    })

    it.each(['another folder', 'no target'])('clears history when the browser reports %s', async (destination) => {
        const path = '/srv/app'
        const codexApi = {
            ...api,
            getCodexSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                sessions: [{ id: 'codex-history', title: 'Old task', cwd: path, file: '/c.jsonl', modifiedAt: 1 }]
            }),
            syncCodexSession: vi.fn(),
        } as unknown as ApiClient
        renderWithQuery(<NewSession api={codexApi} machines={[machine]} initialMachineId="machine-1"
            initialDirectory={path} onSuccess={mocks.onSuccess} />)

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'codexSync.newSessionInline.choose' }))
        await waitFor(() => expect(screen.getByTestId('select-codex-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('select-codex-history'))
        const create = screen.getByTestId('create')
        await waitFor(() => expect(create).toBeEnabled())
        expect(create).toHaveTextContent('newSession.startImport')

        if (destination === 'another folder') pickTarget('/srv/other')
        else act(() => mocks.browserProps!.onTargetChange(null))
        expect(create).toHaveAttribute('title', 'newSession.start')
        pickTarget(path)
        expect(create).toBeEnabled()
        expect(create).toHaveAttribute('title', 'newSession.start')
        expect(codexApi.syncCodexSession).not.toHaveBeenCalled()
    })

    it('imports history without a recorded cwd into the confirmed folder', async () => {
        const path = '/srv/app'
        const codexApi = {
            ...api,
            getCodexSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                sessions: [{ id: 'codex-no-cwd', title: 'Old task', cwd: null, file: '/c.jsonl', modifiedAt: 1 }]
            }),
            syncCodexSession: vi.fn().mockResolvedValue({ success: true, hapiSessionIds: ['hapi-no-cwd'] }),
            resumeSession: vi.fn().mockResolvedValue('hapi-no-cwd')
        } as unknown as ApiClient
        renderWithQuery(<NewSession api={codexApi} machines={[machine]} initialMachineId="machine-1"
            initialDirectory={path} onSuccess={mocks.onSuccess} />)
        pickTarget(path)

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'codexSync.newSessionInline.choose' }))
        await waitFor(() => expect(screen.getByTestId('select-codex-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('select-codex-history'))
        const create = screen.getByTestId('create')
        await waitFor(() => expect(create).toBeEnabled())
        fireEvent.click(create)

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('hapi-no-cwd'))
        expect(codexApi.syncCodexSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            sessionIds: ['codex-no-cwd'], cwd: path, machineId: 'machine-1'
        }))
    })

    it.each(['before', 'after'])('hides and clears the separate folder when history is selected (%s opening it)', async (order) => {
        const path = '/srv/atlas'
        const codexApi = {
            ...api,
            getCodexSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                sessions: [{ id: 'codex-git', title: 'Old task', cwd: path, file: '/c.jsonl', modifiedAt: 1 }]
            }),
            syncCodexSession: vi.fn(),
        } as unknown as ApiClient
        renderWithQuery(<NewSession api={codexApi} machines={[machine]} initialMachineId="machine-1"
            initialDirectory={path} onSuccess={mocks.onSuccess} />)
        pickTarget(path, true)
        if (order === 'after') {
            fireEvent.click(screen.getByTestId('separate-folder-hint'))
            expect(screen.getByTestId('separate-folder')).toHaveAttribute('data-expanded', 'true')
        }

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'codexSync.newSessionInline.choose' }))
        await waitFor(() => expect(screen.getByTestId('select-codex-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('select-codex-history'))
        await waitFor(() => expect(screen.getByTestId('create')).toHaveTextContent('newSession.startImport'))
        expect(screen.queryByTestId('separate-folder-hint')).not.toBeInTheDocument()
        expect(screen.queryByTestId('separate-folder')).not.toBeInTheDocument()
    })

    it('shows a failed import folder check with Retry and re-checks on Retry or reselection', async () => {
        const codexApi = {
            getHubSettings: api.getHubSettings,
            listMachineDirectory: mocks.listMachineDirectory,
            getCodexSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                sessions: [{ id: 'codex-x', title: 'X', cwd: '/srv/app', file: '/x.jsonl', modifiedAt: 1 }]
            })
        } as unknown as ApiClient
        renderWithQuery(<NewSession api={codexApi} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        mocks.checkPathsExists.mockClear()
        mocks.checkPathsExists.mockRejectedValueOnce(new Error('Runner offline'))

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'codexSync.newSessionInline.choose' }))
        await waitFor(() => expect(screen.getByTestId('select-codex-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('select-codex-history'))

        const failure = await screen.findByTestId('import-validation-error')
        expect(failure).toHaveTextContent('Runner offline')
        expect(failure).toHaveClass('bg-red-50')
        expect(screen.getByTestId('create')).toHaveTextContent('newSession.startImport')
        expect(screen.getByTestId('create')).toBeDisabled()

        mocks.checkPathsExists.mockRejectedValueOnce(new Error('Still offline'))
        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'codexSync.newSessionInline.choose' }))
        await waitFor(() => expect(screen.getByTestId('select-codex-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('select-codex-history'))
        await waitFor(() => expect(screen.getByTestId('import-validation-error')).toHaveTextContent('Still offline'))
        expect(mocks.checkPathsExists).toHaveBeenCalledTimes(2)

        fireEvent.click(within(screen.getByTestId('import-validation-error')).getByRole('button', { name: 'button.retry' }))
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        expect(screen.queryByTestId('import-validation-error')).not.toBeInTheDocument()
        expect(mocks.checkPathsExists).toHaveBeenCalledTimes(3)
        expect(mocks.checkPathsExists).toHaveBeenLastCalledWith(['/srv/app'])
    })

    it('spawns exactly the last reported browser target, or nothing while it has none (P2)', async () => {
        const machines = [{ id: 'machine-1' } as Machine, { id: 'machine-2' } as Machine]
        const paths = ['/srv/a', '/srv/b', '/home/me/c']
        type Report = { machineId: string; path: string; isGitRepo: boolean | null } | null
        mocks.spawnSession.mockResolvedValue({ type: 'error', message: 'stop' })
        for (let seed = 1; seed <= 100; seed += 1) {
            const random = mulberry32(seed)
            mocks.spawnSession.mockClear()
            const view = renderWithQuery(<NewSession api={api} machines={machines} initialMachineId="machine-1"
                onSuccess={mocks.onSuccess} />)
            let last: Report = null
            let lastTarget: Exclude<Report, null> | null = null
            const steps = int(random, 1, 8)
            for (let step = 0; step < steps; step += 1) {
                const kind = pick(random, ['target', 'target', 'null', 'git'] as const)
                let report: Report
                if (kind === 'null') {
                    report = null
                } else if (kind === 'git' && lastTarget) {
                    report = { machineId: lastTarget.machineId, path: lastTarget.path, isGitRepo: pick(random, [true, false, null]) }
                } else {
                    report = {
                        machineId: pick(random, machines).id,
                        path: pick(random, paths),
                        isGitRepo: pick(random, [true, false, null])
                    }
                }
                act(() => mocks.browserProps!.onTargetChange(report && { ...report, confirmedAt: Date.now() }))
                last = report
                if (report) lastTarget = report
            }

            if (last === null) {
                expect(screen.getByTestId('create'), `seed ${seed}`).toBeDisabled()
                fireEvent.click(screen.getByTestId('create'))
                expect(mocks.spawnSession, `seed ${seed}`).not.toHaveBeenCalled()
            } else {
                await waitFor(() => expect(screen.getByTestId('create'), `seed ${seed}`).toBeEnabled())
                fireEvent.click(screen.getByTestId('create'))
                await waitFor(() => expect(mocks.spawnSession, `seed ${seed}`).toHaveBeenCalledTimes(1))
                expect(mocks.spawnSession.mock.calls[0]![0], `seed ${seed}`).toMatchObject({
                    machineId: last.machineId, directory: last.path
                })
            }
            view.unmount()
        }
    }, 120_000)

    it('keeps a deep-linked path on its requested machine when only another machine is online', () => {
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="offline-machine"
            initialDirectory="/home/project" onSuccess={mocks.onSuccess} />)
        expect(screen.getByTestId('create')).toBeDisabled()
        expect(screen.getByText('newSession.machineUnavailable')).toBeVisible()
        expect(mocks.spawnSession).not.toHaveBeenCalled()
    })

    it('does not pre-fill the folder from recent paths and hands them to the browser instead', () => {
        const second = { id: 'machine-2', metadata: { displayName: 'Work PC' } } as Machine
        mocks.recentByMachine = { 'machine-1': ['C:/work/Atlas'] }
        const session = (machineId: string, path: string, lastUserMessageAt: number) => ({
            id: path, metadata: { machineId, path }, lastUserMessageAt
        } as SessionSummary)
        mocks.sessions = [
            session('machine-2', '/offline-copy', 5),
            session('machine-1', 'c:\\work\\atlas', 8),
            session('machine-2', '/old', 2),
            session('machine-2', '/latest', 12),
            session('offline', '/archived', 30),
            session('machine-2', '/previous', 10),
        ]
        renderWithQuery(<NewSession api={api} machines={[machine, second]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)

        const browser = mocks.browserProps!
        expect(browser.targetPath).toBe('')
        expect(browser.routeDirectory).toBeUndefined()
        expect(browser.autoCandidates).toEqual({ recentPaths: ['C:/work/Atlas'], recentProjectPaths: ['C:/work/Atlas'] })
        expect(browser.recentProjects.map(({ path, machineTitle, lastActiveAt }) => [path, machineTitle, lastActiveAt])).toEqual([
            ['C:/work/Atlas', expect.any(String), 8],
            ['/latest', 'Work PC', 12],
            ['/previous', 'Work PC', 10],
            ['/offline-copy', 'Work PC', 5],
            ['/old', 'Work PC', 2],
        ])
        expect(screen.getByTestId('create')).toBeDisabled()
    })

    it('keeps the chosen folder and settings when a launch fails', async () => {
        mocks.sessions = [{
            id: 'previous-launch',
            createdAt: 1,
            metadata: { machineId: 'machine-1', path: '/home/other-project', flavor: 'claude' }
        } as SessionSummary]
        mocks.spawnSession.mockResolvedValue({ type: 'error', message: 'Runner disconnected' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)
        pickTarget('/home/other-project')
        await waitFor(() => expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent('Claude'))
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))

        await screen.findByText('Runner disconnected')
        expect(screen.getByTestId('folder-browser-mock')).toHaveAttribute('data-target', '/home/other-project')
        expect(screen.getByTestId('create')).toBeEnabled()
        expect(mocks.onSuccess).not.toHaveBeenCalled()
        expect(mocks.sendMessage).not.toHaveBeenCalled()
        expect(localStorage.getItem(PROJECT_AGENTS_STORAGE_KEY)).toBeNull()
        expect(localStorage.getItem('hapi:newSession:agent')).toBe('codex')
    })

    it('starts from the keyboard only where Enter is meant to start (P7)', async () => {
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'enter-session' })
        const view = renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())

        const list = screen.getByTestId('browser-list')
        const pathInput = screen.getByTestId('browser-path-input')
        list.focus()
        fireEvent.keyDown(list, { key: 'Enter' })
        pathInput.focus()
        fireEvent.keyDown(pathInput, { key: 'Enter' })
        act(() => (document.activeElement as HTMLElement | null)?.blur())
        expect(document.activeElement).toBe(document.body)
        fireEvent.keyDown(document.body, { key: 'Enter', isComposing: true })
        fireEvent.keyDown(document.body, { key: 'Enter', keyCode: 229 })
        fireEvent.keyDown(document.body, { key: 'Enter', repeat: true })
        fireEvent.keyDown(document.body, { key: 'Enter', shiftKey: true })
        fireEvent.keyDown(document.body, { key: 'Enter', altKey: true })
        fireEvent.keyDown(document.body, { key: 'a' })
        list.focus()
        fireEvent.keyDown(list, { key: 'Enter', ctrlKey: true, isComposing: true })
        expect(mocks.spawnSession).not.toHaveBeenCalled()

        act(() => list.blur())
        fireEvent.keyDown(document.body, { key: 'Enter' })
        fireEvent.keyDown(document.body, { key: 'Enter' })
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('enter-session'))
        expect(mocks.spawnSession).toHaveBeenCalledTimes(1)

        mocks.spawnSession.mockClear()
        mocks.onSuccess.mockClear()
        list.focus()
        fireEvent.keyDown(list, { key: 'Enter', ctrlKey: true })
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledTimes(1))
        pathInput.focus()
        fireEvent.keyDown(pathInput, { key: 'Enter', metaKey: true })
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledTimes(2))
        expect(mocks.spawnSession).toHaveBeenCalledTimes(2)

        mocks.spawnSession.mockClear()
        view.unmount()
        fireEvent.keyDown(document.body, { key: 'Enter' })
        fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true })
        expect(mocks.spawnSession).not.toHaveBeenCalled()
        expect(mocks.sendMessage).not.toHaveBeenCalled()
    })

    it('ignores a page Enter while a popover is open (P7)', async () => {
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'unused' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        openAdvancedSettingsPopover()
        act(() => (document.activeElement as HTMLElement | null)?.blur())
        fireEvent.keyDown(document.body, { key: 'Enter' })
        expect(mocks.spawnSession).not.toHaveBeenCalled()
    })

    it('spawns a plain folder for a restored worktree draft on a non-Git target (P6)', async () => {
        saveNewSessionFormDraft({
            agent: 'codex',
            model: 'auto',
            cursorSelectedBase: 'auto',
            machineId: 'machine-1',
            effort: 'auto',
            modelReasoningEffort: 'default',
            serviceTier: 'standard',
            collaborationMode: 'default',
            copilotAgentMode: 'interactive',
            yoloMode: false,
            nativePermissionMode: 'default',
            grokPermissionMode: 'default',
            sessionType: 'worktree',
            worktreeName: 'draft-tree'
        })
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'plain' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
        pickTarget('/srv/app', false)
        expect(screen.queryByTestId('separate-folder-hint')).not.toBeInTheDocument()
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('plain'))
        expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            directory: '/srv/app', sessionType: 'simple', worktreeName: undefined
        }))
    })

    it('keeps a requested separate folder while the same repository reloads', async () => {
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'kept-worktree' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)
        pickTarget('/srv/atlas', true)
        fireEvent.click(screen.getByTestId('separate-folder-hint'))
        fireEvent.change(screen.getByTestId('separate-folder-name'), { target: { value: 'Hero Layout' } })

        // Toggling hidden files reloads the listing: no target, then the same repo again.
        act(() => mocks.browserProps!.onTargetChange(null, { machineId: 'machine-1', path: '/srv/atlas' }))
        expect(screen.getByTestId('create')).toBeDisabled()
        pickTarget('/srv/atlas', null)
        // Git status still pending: Start must not launch in the original checkout.
        expect(screen.getByTestId('create')).toBeDisabled()
        pickTarget('/srv/atlas', true)
        expect(screen.getByTestId('separate-folder')).toHaveAttribute('data-expanded', 'true')
        expect(screen.getByTestId('separate-folder-name')).toHaveValue('Hero Layout')

        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('kept-worktree'))
        expect(mocks.spawnSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            directory: '/srv/atlas', sessionType: 'worktree', worktreeName: 'Hero Layout'
        }))
    })

    it('spawns a worktree only while the separate folder option is visible and open (P6)', async () => {
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'worktree-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)
        pickTarget('/srv/atlas', null)
        expect(screen.queryByTestId('separate-folder-hint')).not.toBeInTheDocument()
        pickTarget('/srv/atlas', true)

        fireEvent.click(screen.getByTestId('separate-folder-hint'))
        expect(screen.getByTestId('separate-folder')).toHaveAttribute('data-expanded', 'true')
        expect(screen.getByTestId('separate-folder-name')).toHaveFocus()
        fireEvent.change(screen.getByTestId('separate-folder-name'), { target: { value: '  Hero Layout  ' } })
        expect(screen.getByTestId('separate-folder-preview')).toHaveTextContent('newSession.separateFolder.expectedLocation')

        pickTarget('/srv/notes', false)
        expect(screen.queryByTestId('separate-folder')).not.toBeInTheDocument()
        pickTarget('/srv/atlas', true)
        expect(screen.getByTestId('separate-folder-hint')).toBeInTheDocument()
        fireEvent.click(screen.getByTestId('separate-folder-hint'))
        expect(screen.getByTestId('separate-folder-name')).toHaveValue('')
        fireEvent.click(screen.getByTestId('separate-folder-dismiss'))
        expect(screen.getByTestId('separate-folder-hint')).toBeInTheDocument()

        fireEvent.click(screen.getByTestId('separate-folder-hint'))
        fireEvent.change(screen.getByTestId('separate-folder-name'), { target: { value: '  Hero Layout  ' } })
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.keyDown(screen.getByTestId('separate-folder-name'), { key: 'Enter' })

        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('worktree-session'))
        expect(mocks.spawnSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            directory: '/srv/atlas', sessionType: 'worktree', worktreeName: 'Hero Layout'
        }))
    })

    it.each(['directory', 'file'] as const)('checks a hidden .git %s before offering a separate Cursor folder', async (type) => {
        mocks.availableAgents.push({ agent: 'cursor', available: true })
        savePreferredAgent('cursor')
        mocks.listMachineDirectory.mockResolvedValue({ success: true, entries: [{ name: '.git', type }] })
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'cursor-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/work/cursor" onSuccess={mocks.onSuccess} />)
        expect(mocks.listMachineDirectory).not.toHaveBeenCalled()
        expect(screen.queryByTestId('separate-folder-hint')).not.toBeInTheDocument()

        pickTarget('/work/cursor', true)
        await waitFor(() => expect(mocks.listMachineDirectory).toHaveBeenCalledExactlyOnceWith(
            'machine-1', '/work/cursor', { includeHidden: true }
        ))
        if (type === 'directory') {
            fireEvent.click(await screen.findByTestId('separate-folder-hint'))
        } else {
            expect(screen.queryByTestId('separate-folder-hint')).not.toBeInTheDocument()
        }
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(mocks.spawnSession).toHaveBeenCalledWith(expect.objectContaining({
            agent: 'cursor', sessionType: type === 'directory' ? 'worktree' : 'simple'
        })))
        if (type === 'file') expect(screen.queryByTestId('separate-folder-hint')).not.toBeInTheDocument()
    })

    it('makes no extra existence requests when entering uncached folders from a deep link', async () => {
        mocks.useRealBrowser = true
        mocks.directorySuggestions = ['/known/one', '/known/two']
        const directory = '/srv/deep'
        const folderApi = {
            ...api,
            checkMachinePathsExists: vi.fn(async (_machineId: string, paths: string[]) => ({
                exists: Object.fromEntries(paths.map((path) => [path, true])),
            })),
            listMachineDirectory: vi.fn(async (_machineId: string, path: string) => ({
                success: true,
                entries: path === directory
                    ? [{ name: 'one', type: 'directory', isGitRepo: true }]
                    : path === `${directory}/one`
                        ? [{ name: 'two', type: 'directory', isGitRepo: false }]
                        : [],
            })),
        }
        renderWithQuery(<NewSession api={folderApi as unknown as ApiClient} machines={[machine]} initialMachineId="machine-1"
            initialDirectory={directory} onSuccess={mocks.onSuccess} />)
        const row = (path: string) => screen.getAllByTestId('folder-row').find((item) => item.dataset.path === path)
        const create = screen.getByTestId('create')
        for (const child of [`${directory}/one`, `${directory}/one/two`]) {
            await waitFor(() => expect(row(child)).toBeDefined())
            fireEvent.click(row(child)!)
            expect(create).toBeEnabled()
            fireEvent.keyDown(screen.getByTestId('folder-browser-list'), { key: 'Enter' })
            expect(create).toBeEnabled()
            await waitFor(() => expect(folderApi.listMachineDirectory.mock.calls.filter(([, path]) => path === child)).toHaveLength(1))
        }
        expect(folderApi.checkMachinePathsExists.mock.calls).toEqual([
            ['machine-1', ['/known/one', '/known/two']],
            ['machine-1', [directory]],
        ])
    })

    it('lets the new-session success handler own the sessions refresh after spawn', async () => {
        const spawnApi = {
            ...api,
            spawnSession: vi.fn().mockResolvedValue({ type: 'success', sessionId: 'spawned' }),
        } as unknown as ApiClient
        const onSuccess = vi.fn(() => {
            void client.invalidateQueries({ queryKey: queryKeys.sessions })
        })
        const { client } = renderWithQuery(<NewSession api={spawnApi} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/srv/project" onSuccess={onSuccess} />)
        const invalidate = vi.spyOn(client, 'invalidateQueries')
        fireEvent.click(screen.getByTestId('create'))
        await waitFor(() => expect(onSuccess).toHaveBeenCalledExactlyOnceWith('spawned'))
        expect(invalidate).toHaveBeenCalledExactlyOnceWith({ queryKey: queryKeys.sessions })
    })

    it('five rapid target changes trigger no batch paths/exists request', async () => {
        mocks.directorySuggestions = ['/srv/a', '/srv/b']
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)
        const before = mocks.pathsChecked.length
        const baseline = mocks.pathsChecked.at(-1)

        for (const path of ['/srv/one', '/srv/two', '/srv/three', '/srv/four', '/srv/five']) {
            pickTarget(path)
        }

        expect(mocks.browserProps!.targetPath).toBe('/srv/five')
        expect(mocks.pathsChecked.length).toBeGreaterThan(before)
        for (const paths of mocks.pathsChecked.slice(before)) {
            expect(paths).toBe(baseline)
        }
        expect(mocks.checkPathsExists).not.toHaveBeenCalled()
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
    })

    it('treats per-cwd model probes as pending until the target settles for 250ms', async () => {
        savePreferredAgent('grok')
        savePreferredLaunchSettings('machine-1', 'grok', {
            model: 'grok-remembered', effort: 'auto', modelReasoningEffort: 'default', cursorSelectedBase: 'auto'
        })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)
        pickTarget('/srv/one')
        pickTarget('/srv/two')
        expect(screen.getByTestId('create')).toBeDisabled()
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled(), { timeout: 1000 })
    })

    it('summarizes defaults in one row and drops "Same as last time" after a manual change', async () => {
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        const row = screen.getByTestId('launch-defaults')
        expect(row).toContainElement(screen.getByTestId('agent-model-trigger'))
        expect(row).toContainElement(screen.getByTestId('create'))
        expect(screen.getByTestId('launch-defaults-reuse')).toHaveTextContent('newSession.defaults.reuse')
        expect(screen.getByTestId('advanced-settings-trigger')).toHaveTextContent(
            'newSession.defaults.effortDefault · newSession.defaults.permissionDefault'
        )
        expect(screen.getByTestId('advanced-settings-trigger')).toHaveAccessibleName(
            'newSession.defaults.effortDefault · newSession.defaults.permissionDefault – newSession.defaults.adjust'
        )

        openAgentModelPopover()
        fireEvent.click(screen.getByTestId('model'))
        expect(screen.queryByTestId('launch-defaults-reuse')).not.toBeInTheDocument()
        expect(screen.getByTestId('agent-model-trigger')).toHaveTextContent('GPT-5.6 Terra')

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByTestId('reasoning'))
        fireEvent.click(screen.getByTestId('permission-mode'))
        expect(screen.getByTestId('advanced-settings-trigger')).toHaveTextContent(
            'newSession.effort.max · newSession.permissionMode.yolo'
        )
    })

    it('drops the reuse prefix after a manual permission change alone', () => {
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)
        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByTestId('permission-mode-plan'))
        expect(screen.queryByTestId('launch-defaults-reuse')).not.toBeInTheDocument()
    })

    it('keeps session type out of advanced settings and its indicator', () => {
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)

        expect(screen.queryByTestId('advanced-settings-indicator')).not.toBeInTheDocument()
        openAgentModelPopover()
        expect(screen.getByDisplayValue('codex')).toBeChecked()
        expect(screen.getByTestId('model')).toBeInTheDocument()

        openAdvancedSettingsPopover()
        expect(screen.getByTestId('reasoning')).toBeInTheDocument()
        expect(screen.getByTestId('permission-mode')).toBeInTheDocument()
        expect(screen.queryByRole('radio', { name: /newSession\.type/ })).not.toBeInTheDocument()

        fireEvent.click(screen.getByTestId('permission-mode'))
        expect(screen.getByTestId('advanced-settings-indicator')).toBeInTheDocument()
    })

    it('returns focus to the separate-folder hint after a keyboard dismiss so Enter does not start', async () => {
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'unused' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)
        pickTarget('/srv/atlas', true)
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        fireEvent.click(screen.getByTestId('separate-folder-hint'))
        const dismiss = screen.getByTestId('separate-folder-dismiss')
        dismiss.focus()
        fireEvent.keyDown(dismiss, { key: 'Enter' })
        fireEvent.click(dismiss)

        const hint = screen.getByTestId('separate-folder-hint')
        expect(document.activeElement).toBe(hint)
        fireEvent.keyDown(hint, { key: 'Enter' })
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(mocks.spawnSession).not.toHaveBeenCalled()
    })

    it.each([
        ['dsh', 'newSession.defaults.adjust'],
        ['cursor', 'newSession.defaults.permissionDefault']
    ] as const)('summarizes %s defaults without an effort part', (agent, summary) => {
        mocks.availableAgents.push({ agent, available: true })
        savePreferredAgent(agent)
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
        const trigger = screen.getByTestId('advanced-settings-trigger')
        expect(trigger).toHaveTextContent(new RegExp(`^${summary.replace(/\./g, '\\.')}$`))
        expect(trigger).not.toHaveTextContent('newSession.defaults.effortDefault')
    })

    it('grows Start for the full import label and drops the keycap and "Same as last time"', async () => {
        const codexApi = {
            getHubSettings: api.getHubSettings,
            listMachineDirectory: mocks.listMachineDirectory,
            getCodexSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                sessions: [{ id: 'codex-native-1', title: 'Old task', cwd: '/srv/app', file: '/c.jsonl', modifiedAt: 1 }]
            })
        } as unknown as ApiClient
        renderWithQuery(<NewSession api={codexApi} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
        const create = screen.getByTestId('create')
        expect(create).toHaveClass('min-w-40')
        expect(create).not.toHaveClass('w-40')
        expect(create).toHaveTextContent('newSession.start')
        expect(create).toHaveAttribute('title', 'newSession.start')
        expect(create.querySelector('kbd')).toHaveTextContent(/^(Ctrl|⌘) ↵$/)
        expect(create.querySelector('kbd')).not.toHaveTextContent('Enter')
        expect(screen.getByTestId('launch-defaults-reuse')).toBeInTheDocument()

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'codexSync.newSessionInline.choose' }))
        await waitFor(() => expect(screen.getByTestId('select-codex-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('select-codex-history'))

        const importStart = screen.getByTestId('create')
        expect(importStart).toHaveTextContent(/^newSession\.startImport$/)
        expect(importStart).toHaveAttribute('title', 'newSession.startImport')
        expect(importStart).toHaveClass('min-w-40')
        expect(importStart.querySelector('kbd')).toBeNull()
        expect(importStart.querySelector('.truncate')).toBeNull()
        expect(importStart.className).not.toContain('truncate')
        expect(screen.queryByTestId('launch-defaults-reuse')).not.toBeInTheDocument()
    })

    it('accepts Ctrl+Enter from inside the open Advanced settings popover', async () => {
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'popover-session' })
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())
        openAdvancedSettingsPopover()
        const inside = screen.getByTestId('reasoning')
        inside.focus()
        fireEvent.keyDown(inside, { key: 'Enter' })
        fireEvent.keyDown(inside, { key: 'Enter', ctrlKey: true, repeat: true })
        fireEvent.keyDown(inside, { key: 'Enter', ctrlKey: true, isComposing: true })
        expect(mocks.spawnSession).not.toHaveBeenCalled()
        fireEvent.keyDown(inside, { key: 'Enter', ctrlKey: true })
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledWith('popover-session'))
        expect(mocks.spawnSession).toHaveBeenCalledTimes(1)
    })

    it('shows launch errors beside the Start button of the mobile expanded overlay', async () => {
        const original = window.matchMedia
        window.matchMedia = ((query: string) => ({
            matches: query === '(max-width: 639px)',
            media: query,
            onchange: null,
            addListener() {},
            removeListener() {},
            addEventListener() {},
            removeEventListener() {},
            dispatchEvent() { return false }
        })) as typeof window.matchMedia
        try {
            mocks.spawnSession.mockResolvedValue({ type: 'error', message: 'Runner disconnected' })
            renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
                initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
            expect(screen.getByTestId('mobile-start-bar')).toHaveClass('pb-3')
            expect(screen.getByTestId('mobile-start-bar').className).not.toContain('safe-area')
            act(() => mocks.browserProps!.onLayoutChange('expanded'))
            const overlay = screen.getByTestId('browser-overlay')
            const create = within(overlay).getByTestId('create')
            expect(create).toHaveClass('w-full')
            await waitFor(() => expect(create).toBeEnabled())
            fireEvent.click(create)
            expect(await within(overlay).findByText('Runner disconnected')).toBeVisible()
        } finally {
            window.matchMedia = original
        }
    })

    it('pins the desktop Start right of a wrapping chip group so label changes never move it', () => {
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
        const row = screen.getByTestId('launch-defaults')
        const chips = screen.getByTestId('launch-defaults-chips')
        const startSlot = screen.getByTestId('launch-start-slot')
        expect(row).toHaveClass('flex-nowrap')
        expect(row).not.toHaveClass('flex-wrap')
        expect(chips).toHaveClass('min-w-0', 'flex-1', 'flex-wrap')
        expect(chips).toContainElement(screen.getByTestId('launch-defaults-reuse'))
        expect(chips).toContainElement(screen.getByTestId('agent-model-trigger'))
        expect(chips).toContainElement(screen.getByTestId('advanced-settings-trigger'))
        expect(chips).not.toContainElement(screen.getByTestId('create'))
        expect(startSlot).toHaveClass('shrink-0')
        expect(startSlot).toContainElement(screen.getByTestId('create'))
        expect(Array.from(row.children)).toEqual([chips, startSlot])
    })

    it('shows a platform-aware modifier keycap on the desktop Start', () => {
        const spy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
        try {
            renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
                initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
            expect(screen.getByTestId('create').querySelector('kbd')).toHaveTextContent('⌘ ↵')
        } finally {
            spy.mockRestore()
        }
        cleanup()
        const linuxSpy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Linux x86_64')
        const uaSpy = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (X11; Linux x86_64)')
        try {
            renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
                initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
            expect(screen.getByTestId('create').querySelector('kbd')).toHaveTextContent('Ctrl ↵')
        } finally {
            linuxSpy.mockRestore()
            uaSpy.mockRestore()
        }
    })

    it('reserves no empty separate-folder slot on phones', () => {
        const restore = mockMobileViewport()
        try {
            renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
                onSuccess={mocks.onSuccess} />)
            pickTarget('/srv/notes', false)
            expect(screen.queryByTestId('separate-folder-hint-slot')).toBeNull()
            pickTarget('/srv/atlas', true)
            expect(screen.getByTestId('separate-folder-hint')).toBeInTheDocument()
        } finally {
            restore()
        }
    })

    it('keeps the separate-folder slot at a fixed height across Git and non-Git targets', () => {
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            onSuccess={mocks.onSuccess} />)
        const row = screen.getByTestId('launch-defaults')
        const slotBefore = () => screen.getByTestId('separate-folder-hint-slot')

        pickTarget('/srv/atlas', true)
        expect(slotBefore()).toHaveClass('h-8')
        expect(slotBefore()).not.toHaveAttribute('aria-hidden')
        expect(screen.getByTestId('separate-folder-hint')).toHaveClass('opacity-100')
        expect(slotBefore().compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(row).toContainElement(screen.getByTestId('create'))

        pickTarget('/srv/notes', false)
        expect(slotBefore()).toHaveClass('h-8')
        expect(slotBefore()).toHaveAttribute('aria-hidden', 'true')
        expect(screen.queryByTestId('separate-folder-hint')).not.toBeInTheDocument()
        expect(slotBefore().querySelector('button')).toHaveClass('opacity-0')
        expect(row).toContainElement(screen.getByTestId('create'))

        pickTarget('/srv/atlas', true)
        expect(slotBefore()).toHaveClass('h-8')
        expect(screen.getByTestId('separate-folder-hint')).toBeInTheDocument()
    })

    it('omits the effort part for a non-reasoning Pi model, like the effort field', () => {
        mocks.availableAgents.push({ agent: 'pi', available: true })
        savePreferredAgent('pi')
        mocks.piModels = [{ provider: 'plain-provider', modelId: 'plain', reasoning: false }] as PiModelSummary[]
        savePreferredLaunchSettings('machine-1', 'pi', {
            model: 'plain-provider/plain', cursorSelectedBase: 'auto', effort: 'auto', modelReasoningEffort: 'default'
        })
        try {
            renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
                initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
            expect(screen.getByTestId('advanced-settings-trigger')).toHaveTextContent(/^newSession\.defaults\.adjust$/)
            openAdvancedSettingsPopover()
            expect(screen.queryByTestId('launch-effort')).not.toBeInTheDocument()
        } finally {
            mocks.piModels = []
        }
    })

    it('omits the effort part for an OpenCode model with zero variants, like the effort field', async () => {
        mocks.availableAgents.push({ agent: 'opencode', available: true })
        savePreferredAgent('opencode')
        mocks.opencodeCurrentModelId = 'provider/current'
        mocks.opencodeVariants = { 'provider/current': [] }
        try {
            renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
                initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
            await waitFor(() => expect(screen.getByTestId('advanced-settings-trigger'))
                .toHaveTextContent(/^newSession\.defaults\.permissionDefault$/))
            openAdvancedSettingsPopover()
            expect(screen.queryByTestId('launch-effort')).not.toBeInTheDocument()
        } finally {
            mocks.opencodeVariants = null
        }
    })

    it('shows the blocking availability status with Retry inside the mobile expanded overlay', async () => {
        const restore = mockMobileViewport()
        try {
            mocks.availabilityError = 'boom'
            renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
                initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
            act(() => mocks.browserProps!.onLayoutChange('expanded'))
            const overlay = screen.getByTestId('browser-overlay')
            expect(within(overlay).getByText('newSession.agentAvailabilityFailed')).toBeVisible()
            const retry = within(overlay).getByRole('button', { name: 'button.retry' })
            fireEvent.click(retry)
            expect(mocks.refetchAvailability).toHaveBeenCalledTimes(1)
            expect(within(overlay).getByTestId('create')).toBeDisabled()
            const status = within(overlay).getByText('newSession.agentAvailabilityFailed')
            expect(status.compareDocumentPosition(within(overlay).getByTestId('create')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        } finally {
            restore()
        }
    })

    it('ignores Ctrl+Enter inside the duplicate-merge dialog but accepts it in the Agent popover and on the page', async () => {
        mocks.spawnSession.mockResolvedValue({ type: 'success', sessionId: 'modal-check' })
        const codexApi = {
            getHubSettings: api.getHubSettings,
            listMachineDirectory: mocks.listMachineDirectory,
            getCodexSessions: vi.fn().mockResolvedValue({
                success: true,
                machineId: 'machine-1',
                sessions: [
                    { id: 'codex-a', title: 'A', cwd: '/srv/app', file: '/a.jsonl', modifiedAt: 1 },
                    { id: 'codex-b', title: 'B', cwd: '/srv/app', file: '/b.jsonl', modifiedAt: 2 }
                ]
            }),
            syncCodexSession: vi.fn().mockResolvedValue({ success: true, syncedCount: 2, hapiSessionIds: ['h-a', 'h-b'] }),
            getCodexDuplicateSessions: vi.fn().mockResolvedValue({
                success: true,
                duplicates: [{ codexSessionId: 'codex-a', hapiSessionIds: ['h-a', 'h-old'] }]
            })
        } as unknown as ApiClient
        renderWithQuery(<NewSession api={codexApi} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())

        openAdvancedSettingsPopover()
        fireEvent.click(screen.getByRole('button', { name: 'codexSync.newSessionInline.choose' }))
        await waitFor(() => expect(screen.getByTestId('bulk-codex-history')).toBeEnabled())
        fireEvent.click(screen.getByTestId('bulk-codex-history'))
        const confirm = await screen.findByRole('dialog', { name: 'codexSync.duplicates.confirm.title' })
        expect(confirm).not.toHaveAttribute('aria-modal')
        const inside = within(confirm).getByRole('button', { name: 'codexSync.duplicates.confirm.confirm' })
        inside.focus()
        fireEvent.keyDown(inside, { key: 'Enter', ctrlKey: true })
        fireEvent.keyDown(inside, { key: 'Enter', metaKey: true })
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(mocks.spawnSession).not.toHaveBeenCalled()
        fireEvent.keyDown(inside, { key: 'Escape' })
        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'codexSync.duplicates.confirm.title' })).not.toBeInTheDocument())
        await waitFor(() => expect(screen.getByTestId('create')).toBeEnabled())

        openAgentModelPopover()
        const model = screen.getByTestId('model')
        model.focus()
        fireEvent.keyDown(model, { key: 'Enter', ctrlKey: true })
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledTimes(1))

        act(() => (document.activeElement as HTMLElement | null)?.blur())
        fireEvent.keyDown(document.body, { key: 'Enter', metaKey: true })
        await waitFor(() => expect(mocks.onSuccess).toHaveBeenCalledTimes(2))
    })

    it('drops "Same as last time" after a Fast mode change', async () => {
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="/srv/app" onSuccess={mocks.onSuccess} />)
        expect(screen.getByTestId('launch-defaults-reuse')).toBeInTheDocument()
        openAdvancedSettingsPopover()
        const fast = await screen.findByRole('combobox', { name: 'newSession.fastMode' })
        fireEvent.change(fast, { target: { value: 'fast' } })
        expect(screen.queryByTestId('launch-defaults-reuse')).not.toBeInTheDocument()
    })

    it('widens the page and folds the title when the browser expands', () => {
        renderWithQuery(<NewSession api={api} machines={[machine]} initialMachineId="machine-1"
            initialDirectory="C:\\repo" onSuccess={mocks.onSuccess} />)
        const root = screen.getByTestId('new-session')
        expect(root).toHaveStyle({ maxWidth: '780px' })
        act(() => mocks.browserProps!.onLayoutChange('expanded'))
        expect(root).toHaveStyle({ maxWidth: '960px' })
        expect(screen.getByTestId('folder-browser-mock')).toHaveAttribute('data-layout', 'expanded')
        expect(screen.queryByTestId('mobile-start-bar')).not.toBeInTheDocument()
    })
})
