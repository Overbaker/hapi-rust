import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { apiErrorMessage } from '@/api/client'
import type { CodexDuplicateSessionGroup, CodexLocalSessionSummary, Machine, MachinePathsExistsResponse } from '@/types/api'
import { CREATABLE_AGENT_FLAVORS, getFlavorLabel, getYoloToggleMigrationMode, usesNativePermissionSelect, usesSharedPermissionModeState, getAgyModelChoices, splitAgyModelSelection, getClaudeEffortLevelsForModel, resolveClaudeEffortForModel } from '@hapi/protocol'
import type { AgentAvailabilityEntry, CodexCollaborationMode, PermissionModeOf, Flavors, PermissionMode, CopilotAgentMode } from '@hapi/protocol'
import { codexModelAdvertisesFastTier } from '@/components/AssistantChat/codexFastMode'
import { usePlatform } from '@/hooks/usePlatform'
import { useMachinePathsExists } from '@/hooks/useMachinePathsExists'
import { useSpawnSession } from '@/hooks/mutations/useSpawnSession'
import { useCodexModels } from '@/hooks/queries/useCodexModels'
import { useCursorModelsForMachine } from '@/hooks/queries/useCursorModelsForMachine'
import { useAgyModels } from '@/hooks/queries/useAgyModels'
import { useClaudeModels } from '@/hooks/queries/useClaudeModels'
import { getClaudeLaunchModelOptions } from '@/components/AssistantChat/modelOptions'
import { getClaudeComposerEffortOptions } from '@/components/AssistantChat/claudeEffortOptions'
import { useDshModelsForMachine } from '@/hooks/queries/useDshModels'
import { useOpencodeModelsForCwd } from '@/hooks/queries/useOpencodeModelsForCwd'
import { useOpencodeModelVariants } from '@/hooks/queries/useOpencodeModelVariants'
import { useGrokModelsForCwd } from '@/hooks/queries/useGrokModelsForCwd'
import { useCopilotModelsForCwd } from '@/hooks/queries/useCopilotModelsForCwd'
import { useKimiModelsForCwd } from '@/hooks/queries/useKimiModelsForCwd'
import { usePiModelsForMachine } from '@/hooks/queries/usePiModelsForMachine'
import { useAgentAvailability } from '@/hooks/queries/useAgentAvailability'
import { useSessions } from '@/hooks/queries/useSessions'
import { useDirectorySuggestions } from '@/hooks/useDirectorySuggestions'
import { getRecentProjects, type ProjectFolder } from './recentProjects'
import { getMachineTitle } from '@/hooks/useMachineLabels'
import { useRecentPaths } from '@/hooks/useRecentPaths'
import { useTranslation } from '@/lib/use-translation'
import { queryKeys } from '@/lib/query-keys'
import { getCodexModelReasoningEfforts } from '@/lib/codexModelCapabilities'
import { saveDraft } from '@/lib/composer-drafts'
import { getFriendlyFolderName, getParentDisplayPath, machinePathKey, sanitizeUserPathInput } from '@/utils/path'
import {
    buildNewSessionCursorModelCatalog,
    buildNewSessionCursorPickerState,
    isCursorEffortWireAllowed,
    resolveCursorBaseFromWire,
    resolveNewSessionCursorBaseSelectValue,
    resolveNewSessionCursorEffortSelectValue,
    resolveWireIdForBaseChange,
    shouldShowCursorModelsUnavailable
} from './newSessionCursorModels'
import { buildCursorEffortPickerOptions, resolveCursorVariantOptions } from '@/lib/cursorModelOptions'
import {
    clearNewSessionFormDraft,
    loadNewSessionFormDraft,
    newSessionDraftMatchesMachine,
    shouldRestoreNewSessionFormDraft
} from './newSessionFormDraft'
import { isOpencodeReasoningEffortValid, MODEL_OPTIONS } from './types'
import type { AgentType, LaunchEffort, CodexReasoningEffort, NewSessionServiceTier, SessionType } from './types'
import { AgentSelector } from './AgentSelector'
import { AgentModelPopover } from './AgentModelPopover'
import { AdvancedSettingsPopover } from './AdvancedSettingsPopover'
import { FolderPickerModal } from './FolderPickerModal'
import { CollaborationModeSelector } from './CollaborationModeSelector'
import { CodexImportActions } from './CodexImportActions'
import { PiImportActions } from './PiImportActions'
import { OpencodeImportActions } from './OpencodeImportActions'
import { ClaudeImportActions } from './ClaudeImportActions'
import { CursorImportActions } from './CursorImportActions'
import { clearBatchImportedCodexSelection, resolveCodexImportRedirectSessionId } from './codexImportMerge'
import { AgyModelSelector } from './AgyModelSelector'
import { CopilotAgentModeSelector } from './CopilotAgentModeSelector'
import { FastModeSelector } from './FastModeSelector'
import { ModelSelector } from './ModelSelector'
import { OpencodeModelSelector } from './OpencodeModelSelector'
import { EffortField } from './EffortField'
import { shouldEnableOpencodeModelDiscovery } from './opencodeModelsGate'
import { buildGrokEffortOptions, buildGrokModelOptions, shouldEnableGrokModelDiscovery } from './grokModels'
import { buildKimiModelOptions, shouldEnableKimiModelDiscovery } from './grokModels'
import { groupModelsByProvider } from '@/components/AssistantChat/piModelGroups'
import { isThinkingLevelSupported } from '@/components/AssistantChat/piThinkingLevelOptions'
import {
    loadPreferredAgent,
    loadPreferredLaunchSettings,
    loadPreferredYoloMode,
    hasSavedPreferredYoloMode,
    resolvePreferredLaunchSettings,
    savePreferredAgent,
    savePreferredLaunchSettings,
    savePreferredYoloMode,
    seedNewSessionFromPeerSpawnDefaults,
    isYoloStylePermissionMode,
} from './preferences'
import { resolvePermissionModeForFlavor } from '@hapi/protocol/peerSpawnDefaults'
import { SessionTypeSelector } from './SessionTypeSelector'
import { PermissionField } from './PermissionField'
import { Spinner } from '@/components/Spinner'
import { CodexSessionSyncDialog } from '@/components/CodexSessionSyncDialog'
import { PiSessionImportDialog } from '@/components/PiSessionImportDialog'
import { OpencodeSessionImportDialog } from '@/components/OpencodeSessionImportDialog'
import { ClaudeSessionImportDialog } from '@/components/ClaudeSessionImportDialog'
import { CursorSessionImportDialog } from '@/components/CursorSessionImportDialog'
import { useLocalSessionImport } from '@/hooks/useLocalSessionImport'
import type { LocalSessionImportApi, LocalSessionListItem } from '@/lib/localSessionImport'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { formatRunnerSpawnError } from '../../utils/formatRunnerSpawnError'
import { markCodexSessionsImported } from '@/lib/codexImportedSessions'
import { useToast } from '@/lib/toast-context'

function FolderIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
    )
}

function ChevronDownIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
        </svg>
    )
}

function ArrowUpIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <line x1="12" y1="19" x2="12" y2="5" />
            <polyline points="5 12 12 5 19 12" />
        </svg>
    )
}

type PendingLaunch = {
    target: ProjectFolder
    phase: 'checking'
} | {
    target: ProjectFolder
    phase: 'validated' | 'ready'
    validation: MachinePathsExistsResponse
}

export function NewSession(props: {
    api: ApiClient
    machines: Machine[]
    isLoading?: boolean
    onSuccess: (sessionId: string) => void
    initialDirectory?: string
    initialMachineId?: string
}) {
    const { haptic } = usePlatform()
    const { t } = useTranslation()
    const { addToast } = useToast()
    const { spawnSession, isPending, error: spawnError } = useSpawnSession(props.api)
    const { sessions, refetch: refetchSessions } = useSessions(props.api)
    const { getRecentPaths, addRecentPath, getLastUsedMachineId, setLastUsedMachineId } = useRecentPaths()
    const hubSettingsQuery = useQuery({
        queryKey: queryKeys.hubSettings,
        queryFn: async () => props.api.getHubSettings(),
        staleTime: 30_000,
        retry: false
    })
    const hubPeerSpawnDefaults = hubSettingsQuery.data?.peerSpawnDefaults
    // Block Create until hub peerSpawnDefaults settle once. Fresh browsers would
    // otherwise POST mount defaults (claude + default) before seeding and bypass a
    // restrictive hub config. Errors unlock Create with local/sticky defaults.
    const hubDefaultsPending = hubSettingsQuery.isPending
    const seededFromHubRef = useRef(false)
    // Snapshot sticky localStorage keys before the mount effect persists the
    // agent. Only explicit toggle edits persist a Yolo preference; mounting or
    // seeding hub defaults must not manufacture a legacy migration candidate.
    const [initialStickyPreferences] = useState(() => {
        try {
            return {
                hasStickyAgent: localStorage.getItem('hapi:newSession:agent') !== null,
                hasStickyYolo: localStorage.getItem('hapi:newSession:yolo') !== null
            }
        } catch {
            return { hasStickyAgent: false, hasStickyYolo: false }
        }
    })
    // Hub permission mode for preferred-launch restore — read via ref so a
    // late getHubSettings resolve does not re-run the effect and wipe edits.
    const hubPermissionModeRef = useRef(hubPeerSpawnDefaults?.permissionMode)
    hubPermissionModeRef.current = hubPeerSpawnDefaults?.permissionMode
    const hubModelsRef = useRef(hubPeerSpawnDefaults?.models)
    hubModelsRef.current = hubPeerSpawnDefaults?.models

    const [requestedMachineId, setMachineId] = useState<string | null>(props.initialMachineId ?? null)
    const selectedMachine = props.machines.find((machine) => machine.id === requestedMachineId) ?? null
    const machineId = selectedMachine?.id ?? null
    const [directory, setDirectory] = useState(props.initialDirectory ?? '')
    const [initialPrompt, setInitialPrompt] = useState('')
    const [folderPicker, setFolderPicker] = useState<{
        machineId: string | null
        focusSearch: boolean
        startOnConfirm: boolean
    } | null>(null)
    const [pendingLaunch, setPendingLaunch] = useState<PendingLaunch | null>(null)
    const [agent, setAgent] = useState<AgentType>(loadPreferredAgent)
    // Snapshot a saved HAPI YOLO toggle for bridge flavors (incl. Cursor after
    // native-select move). null = no sticky key; true/false = migrate into native mode.
    const [legacyYoloBridge] = useState(() => {
        if (!hasSavedPreferredYoloMode()) {
            return null
        }
        return {
            agent: loadPreferredAgent(),
            enabled: loadPreferredYoloMode()
        }
    })
    const [model, setModel] = useState('auto')
    const editedPermissionRef = useRef(false)
    const editedAgentRef = useRef(false)
    const editedModelRef = useRef(false)
    const [cursorSelectedBase, setCursorSelectedBase] = useState('auto')
    const pendingCursorBaseRef = useRef<string | null>(null)
    const [effort, setEffort] = useState<LaunchEffort>('auto')
    const [modelReasoningEffort, setModelReasoningEffort] = useState<CodexReasoningEffort>('default')
    const [opencodeSelectedModel, setOpencodeSelectedModel] = useState<string | null | undefined>(undefined)
    const [serviceTier, setServiceTier] = useState<NewSessionServiceTier>('standard')
    const [collaborationMode, setCollaborationMode] = useState<CodexCollaborationMode>('default')
    const [copilotAgentMode, setCopilotAgentMode] = useState<CopilotAgentMode>('interactive')
    const [yoloMode, setYoloMode] = useState(loadPreferredYoloMode)
    const [nativePermissionMode, setNativePermissionMode] = useState<PermissionMode>('default')
    const [grokPermissionMode, setGrokPermissionMode] = useState<PermissionModeOf<typeof Flavors.grok>>('default')
    const [sessionType, setSessionType] = useState<SessionType>('simple')
    const [worktreeName, setWorktreeName] = useState('')
    const [directoryCreationConfirmed, setDirectoryCreationConfirmed] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [codexImportSessions, setCodexImportSessions] = useState<CodexLocalSessionSummary[]>([])
    const [selectedCodexImportSessionId, setSelectedCodexImportSessionId] = useState<string | null>(null)
    const [codexImportMachineId, setCodexImportMachineId] = useState<string | null>(null)
    const [isLoadingCodexImportSessions, setIsLoadingCodexImportSessions] = useState(false)
    const [codexImportError, setCodexImportError] = useState<string | null>(null)
    const [isImportingCodexSession, setIsImportingCodexSession] = useState(false)
    const [isCodexImportDialogOpen, setIsCodexImportDialogOpen] = useState(false)
    const piImportApiAdapter = useMemo<LocalSessionImportApi>(() => ({
        getLocalSessions: (_flavor, cwd, adapterMachineId) => props.api.getPiSessions(cwd ?? null, adapterMachineId ?? null),
        importLocalSessions: (_flavor, payload) => props.api.importPiSessions(payload)
    }), [props.api])
    const piImport = useLocalSessionImport({
        api: piImportApiAdapter,
        flavor: 'pi',
        directory,
        machineId,
        auto: false
    })
    const [selectedPiImportSessionId, setSelectedPiImportSessionId] = useState<string | null>(null)
    const [isImportingPiSession, setIsImportingPiSession] = useState(false)
    const [isBulkImportingPiSessions, setIsBulkImportingPiSessions] = useState(false)
    const [isPiImportDialogOpen, setIsPiImportDialogOpen] = useState(false)
    const opencodeImportApiAdapter = useMemo<LocalSessionImportApi>(() => ({
        getLocalSessions: (_flavor, cwd, adapterMachineId) => props.api.getOpencodeSessions(cwd ?? null, adapterMachineId ?? null),
        importLocalSessions: (_flavor, payload) => props.api.importOpencodeSessions(payload)
    }), [props.api])
    const opencodeImport = useLocalSessionImport({
        api: opencodeImportApiAdapter,
        flavor: 'opencode',
        directory,
        machineId,
        auto: false
    })
    const [selectedOpencodeImportSessionId, setSelectedOpencodeImportSessionId] = useState<string | null>(null)
    const [isImportingOpencodeSession, setIsImportingOpencodeSession] = useState(false)
    const [isBulkImportingOpencodeSessions, setIsBulkImportingOpencodeSessions] = useState(false)
    const [isOpencodeImportDialogOpen, setIsOpencodeImportDialogOpen] = useState(false)
    const claudeImportApiAdapter = useMemo<LocalSessionImportApi>(() => ({
        getLocalSessions: (_flavor, cwd, adapterMachineId) => props.api.getClaudeSessions(cwd ?? null, adapterMachineId ?? null),
        importLocalSessions: (_flavor, payload) => props.api.importClaudeSessions(payload)
    }), [props.api])
    const claudeImport = useLocalSessionImport({
        api: claudeImportApiAdapter,
        flavor: 'claude',
        directory,
        machineId,
        auto: false
    })
    const [selectedClaudeImportSessionId, setSelectedClaudeImportSessionId] = useState<string | null>(null)
    const [isImportingClaudeSession, setIsImportingClaudeSession] = useState(false)
    const [isBulkImportingClaudeSessions, setIsBulkImportingClaudeSessions] = useState(false)
    const [isClaudeImportDialogOpen, setIsClaudeImportDialogOpen] = useState(false)
    const cursorImportApiAdapter = useMemo<LocalSessionImportApi>(() => ({
        getLocalSessions: (_flavor, cwd, adapterMachineId) => props.api.getCursorSessions(cwd ?? null, adapterMachineId ?? null),
        importLocalSessions: (_flavor, payload) => props.api.importCursorSessions(payload)
    }), [props.api])
    const cursorImport = useLocalSessionImport({
        api: cursorImportApiAdapter,
        flavor: 'cursor',
        directory,
        machineId,
        auto: false
    })
    const [selectedCursorImportSessionId, setSelectedCursorImportSessionId] = useState<string | null>(null)
    const [isImportingCursorSession, setIsImportingCursorSession] = useState(false)
    const [isBulkImportingCursorSessions, setIsBulkImportingCursorSessions] = useState(false)
    const [isCursorImportDialogOpen, setIsCursorImportDialogOpen] = useState(false)
    const [isCreating, setIsCreating] = useState(false)
    const createInFlightRef = useRef(false)
    const [isBulkImportingCodexSessions, setIsBulkImportingCodexSessions] = useState(false)
    const [isRestartingCodexDesktop, setIsRestartingCodexDesktop] = useState(false)
    const [pendingDuplicateSessionIds, setPendingDuplicateSessionIds] = useState<string[]>([])
    const [pendingDuplicateHapiSessionIds, setPendingDuplicateHapiSessionIds] = useState<string[]>([])
    const [duplicateSessionGroups, setDuplicateSessionGroups] = useState<CodexDuplicateSessionGroup[]>([])
    const [isDuplicateMergeConfirmOpen, setIsDuplicateMergeConfirmOpen] = useState(false)
    const [isMergingDuplicateSessions, setIsMergingDuplicateSessions] = useState(false)
    const isFormBusy = Boolean(
        isCreating
        || isPending
        || props.isLoading
        || isImportingCodexSession
        || isBulkImportingCodexSessions
        || isImportingPiSession
        || isBulkImportingPiSessions
        || isImportingOpencodeSession
        || isBulkImportingOpencodeSessions
        || isImportingClaudeSession
        || isBulkImportingClaudeSessions
        || isImportingCursorSession
        || isBulkImportingCursorSessions
    )
    const isFormDisabled = isFormBusy || pendingLaunch !== null
    const rememberModelChoice = useCallback((pickedModel: string | null, cursorBase?: string) => {
        editedModelRef.current = true
        if (!machineId) return
        savePreferredLaunchSettings(machineId, agent, {
            ...loadPreferredLaunchSettings(machineId, agent),
            model: pickedModel ?? 'auto',
            ...(cursorBase !== undefined ? { cursorSelectedBase: cursorBase } : {})
        })
    }, [agent, machineId])

    const worktreeInputRef = useRef<HTMLInputElement>(null)
    const preserveRestoredDraftRef = useRef(false)

    useEffect(() => {
        if (sessionType === 'worktree') {
            worktreeInputRef.current?.focus()
        }
    }, [sessionType])

    useEffect(() => {
        if (preserveRestoredDraftRef.current) {
            return
        }
        setEffort('auto')
        setModelReasoningEffort('default')
        setGrokPermissionMode('default')
        setNativePermissionMode(resolvePermissionModeForFlavor('default', agent))
        setServiceTier('standard')
        setCollaborationMode('default')
        setCopilotAgentMode('interactive')
        if (agent !== 'cursor') {
            setModel('auto')
            setCursorSelectedBase('auto')
        }
    }, [agent])

    useEffect(() => {
        savePreferredAgent(agent)
    }, [agent])

    useEffect(() => {
        if (agent !== 'codex') {
            setSelectedCodexImportSessionId(null)
            setCodexImportSessions([])
            setCodexImportMachineId(null)
            setCodexImportError(null)
        }
    }, [agent])

    useEffect(() => {
        if (props.initialDirectory !== undefined) {
            setDirectory(props.initialDirectory)
        }
    }, [props.initialDirectory])

    useEffect(() => {
        if (props.initialMachineId !== undefined) {
            setMachineId(props.initialMachineId)
        }
    }, [props.initialMachineId])

    const restoredFromBrowseRef = useRef(false)
    useEffect(() => {
        if (restoredFromBrowseRef.current) {
            return
        }
        if (!shouldRestoreNewSessionFormDraft({
            initialDirectory: props.initialDirectory,
            initialMachineId: props.initialMachineId
        })) {
            return
        }
        const draft = loadNewSessionFormDraft()
        if (!draft) {
            return
        }
        const targetMachineId = props.initialMachineId ?? machineId
        if (!newSessionDraftMatchesMachine(draft, targetMachineId)) {
            clearNewSessionFormDraft()
            return
        }
        restoredFromBrowseRef.current = true
        preserveRestoredDraftRef.current = true
        setAgent(draft.agent)
        setModel(draft.model)
        setCursorSelectedBase(draft.cursorSelectedBase)
        setEffort(draft.effort)
        setModelReasoningEffort(draft.modelReasoningEffort)
        setOpencodeSelectedModel(
            draft.agent === 'opencode' && draft.model !== 'auto' ? draft.model : null
        )
        agyModelPickedByUserRef.current = false
        setAgySelectedModel(
            draft.agent === 'agy' && draft.model !== 'auto' ? draft.model : null
        )
        setDshSelectedModel(
            draft.agent === 'dsh' && draft.model !== 'auto' ? draft.model : null
        )
        setServiceTier(draft.serviceTier)
        setCollaborationMode(draft.collaborationMode)
        setCopilotAgentMode(draft.copilotAgentMode)
        setYoloMode(draft.yoloMode)
        setNativePermissionMode(draft.nativePermissionMode)
        setGrokPermissionMode(draft.grokPermissionMode)
        setSessionType(draft.sessionType)
        setWorktreeName(draft.worktreeName)
        clearNewSessionFormDraft()
    }, [
        props.initialDirectory,
        props.initialMachineId,
        machineId
    ])

    // Seed from hub peerSpawnDefaults once (Settings → General).
    // Sticky New Session localStorage agent wins when present (last-used UI);
    // peer spawn / machine spawn always resolve hub server-side.
    // Browse-draft restore wins; explicit form edits after seed are not overwritten.
    // A sticky agent must not suppress hub defaults for unset permission/model.
    useEffect(() => {
        if (seededFromHubRef.current || restoredFromBrowseRef.current || !hubPeerSpawnDefaults) {
            return
        }
        seededFromHubRef.current = true
        const seeded = seedNewSessionFromPeerSpawnDefaults(hubPeerSpawnDefaults)
        const { hasStickyAgent, hasStickyYolo } = initialStickyPreferences
        // If the operator already edited permission/Yolo/model, do not swap the
        // agent — agent-change effects would wipe the restrictive choice.
        const applyHubAgent = !hasStickyAgent
            && !editedAgentRef.current
            && !editedPermissionRef.current
            && !editedModelRef.current
        if (applyHubAgent) {
            setAgent(seeded.agent)
        }
        const targetAgent: AgentType = applyHubAgent ? seeded.agent : agent
        const remappedPermission = resolvePermissionModeForFlavor(
            hubPeerSpawnDefaults.permissionMode,
            targetAgent
        )
        const savedLaunch = machineId
            ? loadPreferredLaunchSettings(machineId, targetAgent)
            : null
        if (!editedPermissionRef.current && !savedLaunch?.permissionMode) {
            const migrationMode = getYoloToggleMigrationMode(targetAgent)
            if (
                legacyYoloBridge?.agent === targetAgent
                && usesSharedPermissionModeState(targetAgent)
                && migrationMode !== null
            ) {
                const bridged = legacyYoloBridge.enabled
                    ? migrationMode
                    : resolvePermissionModeForFlavor('default', targetAgent)
                if (bridged) {
                    setNativePermissionMode(bridged)
                }
            } else if (usesSharedPermissionModeState(targetAgent)) {
                setNativePermissionMode(remappedPermission)
            } else if (targetAgent === 'grok') {
                if (
                    remappedPermission === 'default'
                    || remappedPermission === 'auto'
                    || remappedPermission === 'plan'
                    || remappedPermission === 'bypassPermissions'
                ) {
                    setGrokPermissionMode(remappedPermission)
                } else if (isYoloStylePermissionMode(remappedPermission)) {
                    setGrokPermissionMode('bypassPermissions')
                }
            }
        }
        const hubModelForTarget = hubPeerSpawnDefaults.models[targetAgent]?.trim()
        if (!editedModelRef.current && !savedLaunch?.model && hubModelForTarget) {
            if (targetAgent === 'opencode') {
                setOpencodeSelectedModel(hubModelForTarget)
            } else if (targetAgent === 'agy') {
                setAgySelectedModel(hubModelForTarget)
            } else if (targetAgent === 'dsh') {
                setDshSelectedModel(hubModelForTarget)
            } else {
                setModel(hubModelForTarget)
                if (targetAgent === 'cursor') {
                    setCursorSelectedBase(hubModelForTarget)
                }
            }
        }
        if (!hasStickyYolo && !editedPermissionRef.current) {
            setYoloMode(isYoloStylePermissionMode(remappedPermission))
        }
    }, [agent, hubPeerSpawnDefaults, initialStickyPreferences, legacyYoloBridge, machineId])

    useEffect(() => {
        if (props.machines.length === 0 || requestedMachineId) return

        const lastUsed = getLastUsedMachineId()
        const foundLast = lastUsed ? props.machines.find((m) => m.id === lastUsed) : null

        const next = foundLast ?? props.machines[0]
        setMachineId(next.id)
        if (!props.initialDirectory) setDirectory(getRecentPaths(next.id)[0] ?? '')
    }, [props.machines, requestedMachineId, getLastUsedMachineId, getRecentPaths, props.initialDirectory])

    const agentAvailability = useAgentAvailability({
        api: props.api,
        machineId,
    })
    const agentOptions = useMemo<AgentAvailabilityEntry[]>(() => {
        if (!machineId || agentAvailability.isLoading || agentAvailability.error) return []

        const availabilityByAgent = new Map(
            agentAvailability.agents.map((entry) => [entry.agent, entry])
        )
        return CREATABLE_AGENT_FLAVORS
            .map((agentFlavor) => availabilityByAgent.get(agentFlavor) ?? {
                agent: agentFlavor,
                available: false,
                reason: 'not_found' as const,
            })
    }, [agentAvailability.agents, agentAvailability.error, agentAvailability.isLoading, machineId])
    const availableAgents = useMemo(
        () => agentOptions
            .filter((entry) => entry.available)
            .map((entry) => entry.agent as AgentType),
        [agentOptions]
    )
    const selectedAgentAvailable = availableAgents.includes(agent)

    useEffect(() => {
        if (agentAvailability.isLoading || agentAvailability.error || availableAgents.length === 0) return
        if (availableAgents.includes(agent)) return
        preserveRestoredDraftRef.current = false
        setAgent(availableAgents[0]!)
    }, [agent, agentAvailability.error, agentAvailability.isLoading, availableAgents])
    const codexModelsState = useCodexModels({
        api: props.api,
        machineId,
        enabled: agent === 'codex' && Boolean(machineId)
    })
    const [agySelectedModel, setAgySelectedModel] = useState<string | null>(null)
    // Whether the AGY model on screen is one the user picked here, as opposed to
    // one restored from a draft or a saved preference. A restored model that the
    // machine does not advertise is dropped (it may never have been runnable on
    // this machine); one the user just picked is kept, because the catalog can
    // change under an open form while they are looking at it.
    const agyModelPickedByUserRef = useRef(false)
    const [dshSelectedModel, setDshSelectedModel] = useState<string | null>(null)
    const runnerSpawnError = useMemo(
        () => formatRunnerSpawnError(selectedMachine),
        [selectedMachine]
    )
    const codexModelOptions = useMemo(() => {
        const options = [{ value: 'auto', label: 'Default' }]
        for (const codexModel of codexModelsState.models) {
            options.push({
                value: codexModel.id,
                label: codexModel.displayName
            })
        }
        if (model !== 'auto' && !options.some((option) => option.value === model)) {
            options.splice(1, 0, { value: model, label: model })
        }
        return options
    }, [codexModelsState.models, model])
    const codexSupportedReasoningEfforts = useMemo(
        () => getCodexModelReasoningEfforts(codexModelsState.models, model),
        [codexModelsState.models, model]
    )
    const codexReasoningEffortOptions = useMemo(
        () => codexSupportedReasoningEfforts?.map((value) => ({ value })),
        [codexSupportedReasoningEfforts]
    )

    useEffect(() => {
        if (
            agent !== 'codex'
            || modelReasoningEffort === 'default'
            || !codexSupportedReasoningEfforts
            || codexSupportedReasoningEfforts.includes(modelReasoningEffort)
        ) {
            return
        }
        setModelReasoningEffort('default')
    }, [agent, codexSupportedReasoningEfforts, modelReasoningEffort])


    useEffect(() => {
        if (
            agent !== 'codex'
            || model === 'auto'
            || codexModelsState.isLoading
            || codexModelsState.error
        ) {
            return
        }
        if (!codexModelsState.models.some((candidate) => candidate.id === model)) {
            setModel('auto')
        }
    }, [agent, codexModelsState.error, codexModelsState.isLoading, codexModelsState.models, model])
    const showCodexFastMode = agent === 'codex'
        && !codexModelsState.error
        && codexModelAdvertisesFastTier(model === 'auto' ? null : model, codexModelsState.models)

    useEffect(() => {
        // Wait for the Codex model catalog to settle before clearing Fast;
        // otherwise Browse → remount restores serviceTier: 'fast' and this
        // effect would wipe it while models are still loading.
        if (agent === 'codex' && codexModelsState.isLoading) {
            return
        }
        if (!showCodexFastMode && serviceTier !== 'standard') {
            setServiceTier('standard')
        }
    }, [agent, codexModelsState.isLoading, showCodexFastMode, serviceTier])
    const cursorModelsState = useCursorModelsForMachine({
        api: props.api,
        machineId,
        enabled: agent === 'cursor' && Boolean(machineId)
    })
    const cursorPicker = useMemo(
        () => buildNewSessionCursorPickerState(
            cursorModelsState.availableModels,
            model,
            cursorModelsState.cliModelSkus
        ),
        [cursorModelsState.availableModels, cursorModelsState.cliModelSkus, model]
    )
    const availableCursorCatalog = useMemo(
        () => buildNewSessionCursorModelCatalog(
            cursorModelsState.availableModels,
            'auto',
            cursorModelsState.cliModelSkus
        ),
        [cursorModelsState.availableModels, cursorModelsState.cliModelSkus]
    )

    useEffect(() => {
        if (
            agent !== 'cursor'
            || cursorModelsState.isLoading
            || cursorModelsState.error
        ) {
            return
        }
        if (model !== 'auto' && !availableCursorCatalog.wireToBase.has(model)) {
            setModel('auto')
            setCursorSelectedBase('auto')
            return
        }
        if (
            cursorSelectedBase !== 'auto'
            && !availableCursorCatalog.variantsByBase.has(cursorSelectedBase)
        ) {
            setCursorSelectedBase('auto')
        }
    }, [
        agent,
        availableCursorCatalog,
        cursorModelsState.error,
        cursorModelsState.isLoading,
        cursorSelectedBase,
        model
    ])

    const cursorBaseSelectValue = useMemo(
        () => resolveNewSessionCursorBaseSelectValue(cursorPicker, cursorSelectedBase),
        [cursorPicker, cursorSelectedBase]
    )

    const cursorVariantOptions = useMemo(() => {
        if (cursorPicker.mode !== 'dual') {
            return cursorPicker.effortOptions
        }
        const baseKey = cursorBaseSelectValue !== 'auto'
            ? cursorBaseSelectValue
            : cursorPicker.baseKey
        return buildCursorEffortPickerOptions(resolveCursorVariantOptions(baseKey ?? null, cursorPicker.catalog))
    }, [cursorPicker, cursorBaseSelectValue])

    const cursorVariantSelectOptions = useMemo(() => {
        if (cursorVariantOptions.length === 0) {
            return []
        }
        return [
            { value: 'auto', label: t('newSession.model.selectVariant') },
            ...cursorVariantOptions
        ]
    }, [cursorVariantOptions, t])

    const cursorEffortSelectValue = useMemo(
        () => resolveNewSessionCursorEffortSelectValue(model, cursorVariantOptions),
        [model, cursorVariantOptions]
    )

    useEffect(() => {
        if (agent !== 'cursor' || cursorModelsState.isLoading) {
            return
        }
        if (model === 'auto' && cursorSelectedBase !== 'auto') {
            return
        }
        if (model === 'auto') {
            return
        }
        const base = resolveCursorBaseFromWire(model, cursorPicker.catalog)
        if (cursorSelectedBase === base) {
            return
        }
        setCursorSelectedBase(base)
    }, [
        agent,
        model,
        cursorModelsState.isLoading,
        cursorPicker.catalog,
        cursorSelectedBase
    ])

    const showCursorVariantPicker = cursorPicker.mode === 'dual' && cursorVariantOptions.length > 1

    useEffect(() => {
        if (agent !== 'cursor' || cursorModelsState.isLoading) {
            return
        }
        const pendingBase = pendingCursorBaseRef.current
        if (!pendingBase) {
            return
        }
        if (cursorPicker.catalog.variantsByBase.size === 0) {
            return
        }
        pendingCursorBaseRef.current = null
        if (pendingBase === 'auto') {
            setModel('auto')
            return
        }
        const wireId = resolveWireIdForBaseChange(pendingBase, cursorPicker.catalog, model) ?? 'auto'
        rememberModelChoice(wireId, pendingBase)
        setModel(wireId)
    }, [
        agent,
        cursorModelsState.isLoading,
        cursorPicker.catalog,
        model,
        rememberModelChoice
    ])
    const cursorModelPickersDisabled = isFormDisabled
        || Boolean(cursorModelsState.error)
        || cursorModelsState.isLoading
        || !machineId
    const cursorModelsUnavailable = shouldShowCursorModelsUnavailable({
        agent,
        isLoading: cursorModelsState.isLoading,
        error: cursorModelsState.error,
        availableModels: cursorModelsState.availableModels
    })

    const recentPaths = useMemo(
        () => getRecentPaths(machineId),
        [getRecentPaths, machineId]
    )

    const trimmedDirectory = directory.trim()
    const allPaths = useDirectorySuggestions(machineId, sessions, recentPaths)

    const defaultPickerMachine = machineId ?? props.machines[0]?.id ?? null
    const pickerMachineId = folderPicker?.machineId ?? defaultPickerMachine
    const pickerRecentPaths = useMemo(() => getRecentPaths(pickerMachineId), [getRecentPaths, pickerMachineId])
    const pickerKnownPaths = useDirectorySuggestions(pickerMachineId, sessions, pickerRecentPaths)
    const pathsToCheck = useMemo(
        () => Array.from(new Set([
            ...(trimmedDirectory ? [trimmedDirectory] : []),
            ...allPaths
        ])).slice(0, 1000),
        [allPaths, trimmedDirectory]
    )

    const { pathExistence, outsideWorkspaceRoots, checkPathsExists } = useMachinePathsExists(
        props.api,
        machineId,
        pathsToCheck
    )

    const pendingValidation = pendingLaunch && pendingLaunch.phase !== 'checking'
        && pendingLaunch.target.machineId === machineId && pendingLaunch.target.path === trimmedDirectory
        ? pendingLaunch.validation
        : null
    const directoryExists = pendingValidation?.exists[trimmedDirectory] ?? pathExistence[trimmedDirectory]
    const opencodeModelsState = useOpencodeModelsForCwd({
        api: props.api,
        machineId,
        cwd: trimmedDirectory,
        // Gate on positive existence: typing partial paths must not spawn an
        // expensive `opencode acp` probe for a non-existent cwd while the
        // existence check is in flight.
        enabled: shouldEnableOpencodeModelDiscovery({
            agent,
            machineId,
            cwd: trimmedDirectory,
            cwdExists: directoryExists,
        })
    })
    const opencodeVariantsState = useOpencodeModelVariants({
        api: props.api,
        machineId,
        cwd: trimmedDirectory || null,
        enabled: shouldEnableOpencodeModelDiscovery({
            agent,
            machineId,
            cwd: trimmedDirectory,
            cwdExists: directoryExists,
        })
    })
    // OpenCode model option values are provider-qualified (`provider/model`),
    // matching the variant catalog keys from the OpenCode server `/provider`
    // endpoint. undefined = not applicable / no selection; null = loading or
    // failed (static fallback); [] = catalog loaded and the selected model
    // has no variants (hide the field — matches mid-session behavior).
    const opencodeVariantOptions = useMemo(() => {
        if (agent !== 'opencode' || !machineId) {
            return undefined
        }
        const effectiveModelId = !opencodeSelectedModel || opencodeSelectedModel === 'auto'
            ? opencodeModelsState.currentModelId
            : opencodeSelectedModel
        if (!effectiveModelId) {
            return null
        }
        if (opencodeVariantsState.isLoading || opencodeVariantsState.error || !opencodeVariantsState.variants) {
            return null
        }
        return opencodeVariantsState.variants[effectiveModelId] ?? []
        // Primitive/state-slice deps: the hook returns a fresh object per render,
        // and a per-render options array would retrigger the reset effect below.
    }, [agent, machineId, opencodeSelectedModel, opencodeModelsState.currentModelId, opencodeVariantsState.variants, opencodeVariantsState.isLoading, opencodeVariantsState.error])
    const opencodeCatalogPending = agent === 'opencode'
        && trimmedDirectory !== ''
        && (
            directoryExists === undefined
            || (directoryExists === true
                && (opencodeModelsState.isLoading || opencodeVariantsState.isLoading))
        )

    useEffect(() => {
        if (
            agent !== 'opencode'
            || modelReasoningEffort === 'default'
            || opencodeCatalogPending
        ) {
            return
        }
        const dynamicVariants = opencodeVariantOptions ?? null
        if (!isOpencodeReasoningEffortValid(modelReasoningEffort, dynamicVariants)) {
            setModelReasoningEffort('default')
        }
    }, [agent, modelReasoningEffort, opencodeVariantOptions, opencodeCatalogPending])
    const grokModelsState = useGrokModelsForCwd({
        api: props.api,
        machineId,
        cwd: trimmedDirectory,
        enabled: shouldEnableGrokModelDiscovery({
            agent,
            machineId,
            cwd: trimmedDirectory,
            cwdExists: directoryExists,
        })
    })
    const copilotModelsState = useCopilotModelsForCwd({
        api: props.api,
        machineId,
        cwd: trimmedDirectory,
        enabled: agent === 'copilot' && directoryExists === true
    })
    const kimiModelsState = useKimiModelsForCwd({
        api: props.api,
        machineId,
        cwd: trimmedDirectory,
        enabled: shouldEnableKimiModelDiscovery({
            agent,
            machineId,
            cwd: trimmedDirectory,
            cwdExists: directoryExists,
        })
    })
    const kimiModelOptions = useMemo(
        () => buildKimiModelOptions(kimiModelsState.availableModels),
        [kimiModelsState.availableModels]
    )
    const copilotModelOptions = useMemo(
        () => [
            { value: 'auto', label: 'Auto' },
            ...copilotModelsState.availableModels
                .filter((candidate) => candidate.modelId !== 'auto')
                .map((candidate) => ({
                    value: candidate.modelId,
                    label: candidate.name ?? candidate.modelId
                }))
        ],
        [copilotModelsState.availableModels]
    )
    const grokModelOptions = useMemo(
        () => buildGrokModelOptions(grokModelsState.availableModels),
        [grokModelsState.availableModels]
    )
    const grokEffortOptions = useMemo(
        () => buildGrokEffortOptions(
            grokModelsState.availableModels,
            model,
            grokModelsState.currentModelId
        ),
        [grokModelsState.availableModels, grokModelsState.currentModelId, model]
    )
    useEffect(() => {
        if (
            agent === 'grok'
            && grokPermissionMode === 'auto'
            && grokModelsState.autoPermissionModeSupported === false
        ) {
            setGrokPermissionMode('default')
        }
    }, [agent, grokPermissionMode, grokModelsState.autoPermissionModeSupported])
    const agyModelsState = useAgyModels({
        api: props.api,
        machineId,
        enabled: agent === 'agy' && Boolean(machineId)
    })
    const agyModelChoices = useMemo(
        () => getAgyModelChoices(agyModelsState.availableModels),
        [agyModelsState.availableModels]
    )
    const agySelectedChoice = agyModelChoices.find((choice) => choice.modelId === agySelectedModel)
    const agyEffortOptions = agySelectedChoice?.supportedEfforts.map((level) => ({
        value: level,
        label: level === 'xhigh' ? 'XHigh' : level.charAt(0).toUpperCase() + level.slice(1)
    })) ?? []
    const dshModelsState = useDshModelsForMachine({
        api: props.api,
        machineId,
        enabled: agent === 'dsh' && Boolean(machineId)
    })
    const piModelsState = usePiModelsForMachine({
        api: props.api,
        machineId,
        enabled: agent === 'pi' && Boolean(machineId)
    })
    const claudeModelsState = useClaudeModels({
        api: props.api,
        machineId,
        enabled: agent === 'claude' && Boolean(machineId)
    })
    const claudeModelOptions = useMemo(() => (
        agent === 'claude'
            ? getClaudeLaunchModelOptions(claudeModelsState.availableModels, model, t('newSession.claudeModel.notListed'), t('misc.otherModels'))
            : undefined
    ), [agent, claudeModelsState.availableModels, model, t])
    const claudeEffortOptions = useMemo(() => {
        const levels = getClaudeEffortLevelsForModel(model === 'auto' ? null : model, claudeModelsState.availableModels)
        return levels
            ? getClaudeComposerEffortOptions(effort, levels).map((option) => ({ value: option.value ?? 'auto', label: option.label }))
            : undefined
    }, [claudeModelsState.availableModels, model, effort])
    // However the model got here (picked, restored from a preference or a
    // draft, or the catalog arriving after it), an effort that model does not
    // offer is dropped. Only the Claude catalog carries effort levels, so other
    // agents keep their effort.
    useEffect(() => {
        const nextEffort = resolveClaudeEffortForModel(
            effort === 'auto' ? null : effort,
            model === 'auto' ? null : model,
            claudeModelsState.availableModels
        )
        if ((nextEffort ?? 'auto') !== effort) {
            setEffort('auto')
        }
    }, [claudeModelsState.availableModels, model, effort])
    // Pi models are grouped by provider (optionSource: 'machine' in the agent
    // config descriptor). Option values are provider-qualified
    // (`provider/modelId`) so two providers sharing a modelId stay distinct;
    // the CLI startup match resolves the qualified id before applying set_model.
    const piModelOptions = useMemo(() => {
        const groups = groupModelsByProvider(piModelsState.availableModels)
        return [
            { value: 'auto', label: 'Default' },
            ...groups.flatMap((group) => group.models.map((model) => ({
                value: `${model.provider || 'unknown'}/${model.modelId}`,
                label: model.name ?? model.modelId,
                group: group.provider === 'unknown' ? t('misc.otherModels') : group.label,
            }))),
        ]
    }, [piModelsState.availableModels, t])
    const piSelectedModel = useMemo(() => {
        if (agent !== 'pi' || model === 'auto') return null
        const slash = model.indexOf('/')
        if (slash > 0) {
            const provider = model.slice(0, slash)
            const modelId = model.slice(slash + 1)
            return piModelsState.availableModels.find(
                (candidate) => candidate.provider === provider && candidate.modelId === modelId
            ) ?? null
        }
        return piModelsState.availableModels.find((candidate) => candidate.modelId === model) ?? null
    }, [agent, model, piModelsState.availableModels])
    useEffect(() => {
        // A non-reasoning Pi model must not carry a stale launch effort (the
        // CLI would reject it and fall back to Pi's default), and a level the
        // selected model's thinkingLevelMap marks unsupported must not survive
        // a model switch (mirrors the HappyComposer effort reconciliation).
        if (agent !== 'pi' || effort === 'auto') {
            return
        }
        if (piSelectedModel?.reasoning === false) {
            setEffort('auto')
            return
        }
        // Reset a level the current selection cannot offer, so a level the
        // field no longer renders can never be submitted. This covers:
        //   - a resolved model whose map excludes the level;
        //   - the Default selection (model === 'auto', no map, hides xhigh/max);
        //   - a failed catalog request, where a restored explicit model stays
        //     unresolved for good and creation is not blocked (only loading
        //     gates it), so waiting for a map that will never arrive would let
        //     the hidden level through.
        // While a concrete model is still resolving (no error yet) do not
        // reset — the map may still prove a restored xhigh/max valid.
        const piSelectionSettled = model === 'auto'
            || Boolean(piSelectedModel)
            || Boolean(piModelsState.error)
        if (
            piSelectionSettled
            && !isThinkingLevelSupported(effort, piSelectedModel?.thinkingLevelMap)
        ) {
            setEffort('auto')
        }
    }, [agent, model, piSelectedModel, piModelsState.error, effort])
    useEffect(() => {
        // Reconcile a restored Pi selection with the live machine catalog
        // (mirrors the Codex/Grok/Copilot validation effects). A model that
        // left the catalog must not stay in state: the native select would
        // visually fall back to Default while Create still sends the stale id.
        if (
            agent !== 'pi'
            || piModelsState.isLoading
            || piModelsState.error
            || model === 'auto'
        ) {
            return
        }
        if (!piModelOptions.some((option) => option.value === model)) {
            setModel('auto')
            setEffort('auto')
        }
    }, [agent, model, piModelOptions, piModelsState.error, piModelsState.isLoading])
    useEffect(() => {
        if (preserveRestoredDraftRef.current) {
            return
        }
        // Reset selection when agent / machine changes. The default is "Default"
        // (null → no --model → agy uses its own default); we intentionally do NOT
        // auto-pick the first model, so the user's explicit "Default" choice
        // sticks instead of snapping to the first option.
        agyModelPickedByUserRef.current = false
        setAgySelectedModel(null)
        setDshSelectedModel(null)
    }, [agent, machineId])

    useEffect(() => {
        if (
            agent !== 'dsh'
            || dshModelsState.isLoading
            || dshModelsState.error
            || dshSelectedModel === null
        ) {
            return
        }
        // Catalog changed under the open form; drop selections it no longer
        // advertises (a stale tuple would be rejected by the ACP server).
        if (!dshModelsState.availableModels.some((candidate) => candidate.modelId === dshSelectedModel)) {
            setDshSelectedModel(null)
        }
    }, [
        agent,
        dshModelsState.availableModels,
        dshModelsState.error,
        dshModelsState.isLoading,
        dshSelectedModel
    ])

    useEffect(() => {
        if (agent !== 'agy' || agyModelsState.isLoading || agyModelsState.error
            || agyModelsState.availableModels.length === 0) return
        if (agySelectedModel === null) {
            if (effort !== 'auto') setEffort('auto')
            return
        }
        const selection = splitAgyModelSelection(agySelectedModel)
        const choice = agyModelChoices.find((candidate) => candidate.modelId === agySelectedModel)
            ?? agyModelChoices.find((candidate) => candidate.modelId === selection.model)
        if (!choice) {
            if (!agyModelPickedByUserRef.current) {
                setAgySelectedModel(null)
                setEffort('auto')
            }
            return
        }
        if (choice.modelId !== agySelectedModel) setAgySelectedModel(choice.modelId)
        const nextEffort = effort === 'auto' && choice.modelId !== agySelectedModel
            ? selection.effort ?? 'auto'
            : effort
        setEffort(choice.supportedEfforts.some((level) => level === nextEffort) ? nextEffort : 'auto')
    }, [agent, agyModelsState.availableModels, agyModelsState.error, agyModelsState.isLoading,
        agyModelChoices, agySelectedModel, effort])

    useEffect(() => {
        // Restore a remembered model when it is still advertised for this cwd;
        // otherwise auto-pick the backend default.
        if (
            agent !== 'opencode'
            || directoryExists !== true
            || opencodeModelsState.isLoading
            || opencodeModelsState.error
        ) {
            return
        }
        // null = explicit "Default" choice (or a restored Default preference) —
        // never overwrite it with a concrete model. Only `undefined` (no choice
        // made yet) triggers initialization.
        if (opencodeSelectedModel === null) {
            return
        }
        if (
            opencodeSelectedModel !== undefined
            && opencodeModelsState.availableModels.some(
                (candidate) => candidate.modelId === opencodeSelectedModel
            )
        ) {
            return
        }
        const rememberedModel = machineId
            ? loadPreferredLaunchSettings(machineId, 'opencode')?.model
            : null
        if (rememberedModel === 'auto') {
            setOpencodeSelectedModel(null)
            return
        }
        const rememberedModelAvailable = rememberedModel
            && opencodeModelsState.availableModels.some(
                (candidate) => candidate.modelId === rememberedModel
            )
        const fallback = (rememberedModelAvailable ? rememberedModel : null)
            ?? opencodeModelsState.currentModelId
            ?? opencodeModelsState.availableModels[0]?.modelId
            ?? null
        setOpencodeSelectedModel(fallback)
    }, [
        agent,
        directoryExists,
        opencodeModelsState.availableModels,
        opencodeModelsState.currentModelId,
        opencodeModelsState.error,
        opencodeModelsState.isLoading,
        opencodeSelectedModel,
        machineId
    ])
    useEffect(() => {
        // Reset selection when agent / machine / directory changes; new probe = new defaults.
        // `undefined` = uninitialized (probe again); `null` = explicit Default choice.
        if (preserveRestoredDraftRef.current) {
            return
        }
        setOpencodeSelectedModel(undefined)
    }, [agent, machineId, trimmedDirectory])

    const usesNativeSelect = usesNativePermissionSelect(agent)
    const usesSharedPermissionMode = usesSharedPermissionModeState(agent)

    useEffect(() => {
        if (!machineId || preserveRestoredDraftRef.current) {
            return
        }

        const savedLaunch = loadPreferredLaunchSettings(machineId, agent)
        const preferred = resolvePreferredLaunchSettings(
            agent,
            savedLaunch,
            legacyYoloBridge?.agent === agent ? legacyYoloBridge.enabled : null,
            hubPermissionModeRef.current
        )

        const hubModel = hubModelsRef.current?.[agent]?.trim()
        // Explicit saved `auto` is native Default — do not replace with hub model.
        // Absent saved model may still inherit the hub flavor model.
        const nextModel = agent === 'opencode'
            ? 'auto'
            : savedLaunch?.model !== undefined
                ? preferred.model
                : (hubModel || preferred.model)
        setModel(nextModel)
        setCursorSelectedBase(
            preferred.cursorSelectedBase !== 'auto'
                ? preferred.cursorSelectedBase
                : savedLaunch?.cursorSelectedBase !== undefined
                    ? preferred.cursorSelectedBase
                    : (agent === 'cursor' && hubModel ? hubModel : preferred.cursorSelectedBase)
        )
        setEffort(preferred.effort)
        setModelReasoningEffort(preferred.modelReasoningEffort)
        setServiceTier(agent === 'codex' ? preferred.serviceTier ?? 'standard' : 'standard')
        if (usesSharedPermissionMode) {
            setNativePermissionMode(preferred.permissionMode ?? resolvePermissionModeForFlavor('default', agent))
        }
        if (agent === 'grok' && !editedPermissionRef.current) {
            const hubMode = hubPermissionModeRef.current
            if (
                hubMode === 'default'
                || hubMode === 'auto'
                || hubMode === 'plan'
                || hubMode === 'bypassPermissions'
            ) {
                setGrokPermissionMode(hubMode)
            } else if (hubMode && isYoloStylePermissionMode(hubMode)) {
                setGrokPermissionMode('bypassPermissions')
            }
        }
        // Flavor-specific selectors own the spawn model for OpenCode / AGY.
        // Prefer a concrete saved model, else hub, else native Default (null).
        if (agent === 'opencode') {
            if (savedLaunch?.model !== undefined && savedLaunch.model !== 'auto') {
                setOpencodeSelectedModel(savedLaunch.model)
            } else if (savedLaunch?.model === 'auto') {
                setOpencodeSelectedModel(null)
            } else {
                setOpencodeSelectedModel(hubModel || null)
            }
        } else {
            setOpencodeSelectedModel(null)
        }
        agyModelPickedByUserRef.current = false
        if (agent === 'agy') {
            if (savedLaunch?.model !== undefined && savedLaunch.model !== 'auto') {
                setAgySelectedModel(savedLaunch.model)
            } else if (savedLaunch?.model === 'auto') {
                setAgySelectedModel(null)
            } else {
                setAgySelectedModel(hubModel || null)
            }
        } else {
            setAgySelectedModel(null)
        }
        // Validate restored DSH models against the selected machine's catalog.
        setDshSelectedModel(
            agent === 'dsh' && nextModel !== 'auto' ? nextModel : null
        )
    }, [agent, legacyYoloBridge, machineId, usesSharedPermissionMode])

    useEffect(() => {
        if (
            agent !== 'grok'
            || directoryExists !== true
            || grokModelsState.isLoading
            || grokModelsState.error
        ) {
            return
        }
        if (
            model !== 'auto'
            && !grokModelsState.availableModels.some((candidate) => candidate.modelId === model)
        ) {
            setModel('auto')
        }
        if (
            effort !== 'auto'
            && !grokEffortOptions.some((option) => option.value === effort)
        ) {
            setEffort('auto')
        }
    }, [
        agent,
        directoryExists,
        effort,
        grokEffortOptions,
        grokModelsState.availableModels,
        grokModelsState.error,
        grokModelsState.isLoading,
        model
    ])
    useEffect(() => {
        if (
            agent === 'copilot'
            && directoryExists === true
            && !copilotModelsState.isLoading
            && !copilotModelsState.error
            && model !== 'auto'
            && !copilotModelsState.availableModels.some((candidate) => candidate.modelId === model)
        ) {
            setModel('auto')
        }
    }, [
        agent,
        copilotModelsState.availableModels,
        copilotModelsState.error,
        copilotModelsState.isLoading,
        directoryExists,
        model
    ])
    useEffect(() => {
        if (
            agent === 'kimi'
            && directoryExists === true
            && !kimiModelsState.isLoading
            && !kimiModelsState.error
            && model !== 'auto'
            && !kimiModelsState.availableModels.some((candidate) => candidate.modelId === model)
        ) {
            setModel('auto')
        }
    }, [
        agent,
        kimiModelsState.availableModels,
        kimiModelsState.error,
        kimiModelsState.isLoading,
        directoryExists,
        model
    ])

    const currentDirectoryExists = trimmedDirectory ? pathExistence[trimmedDirectory] : undefined
    const directoryOutsideWorkspaceRoots = trimmedDirectory
        ? outsideWorkspaceRoots.has(trimmedDirectory)
        : false
    const needsDirectoryCreationWarning = !directoryOutsideWorkspaceRoots
        && sessionType === 'simple'
        && trimmedDirectory !== ''
        && currentDirectoryExists === false
    const missingWorktreeDirectory = !directoryOutsideWorkspaceRoots
        && sessionType === 'worktree'
        && trimmedDirectory !== ''
        && currentDirectoryExists === false
    const directoryStatusMessage = directoryOutsideWorkspaceRoots
        ? t('newSession.directoryOutsideWorkspaceRoots')
        : missingWorktreeDirectory
        ? t('session.directoryMissingWorktree')
        : needsDirectoryCreationWarning
            ? (
                directoryCreationConfirmed
                    ? t('session.directoryMissingSimpleConfirm')
                    : t('session.directoryMissingSimple')
            )
            : null
    const directoryStatusTone = directoryOutsideWorkspaceRoots || missingWorktreeDirectory
        ? 'error'
        : needsDirectoryCreationWarning
            ? 'warning'
            : null
    const createLabel = needsDirectoryCreationWarning && directoryCreationConfirmed
        ? t('session.createAndCreateDirectory')
        : undefined

    useEffect(() => {
        setDirectoryCreationConfirmed(false)
    }, [machineId, sessionType, trimmedDirectory])

    const handleArchiveCodexImportSession = useCallback(async (session: CodexLocalSessionSummary) => {
        if (!props.api) return
        const result = await props.api.archiveCodexSession(session.id, codexImportMachineId ?? machineId)
        if (!result.success) {
            throw new Error(result.error)
        }
        setCodexImportSessions((current) => current.filter((item) => item.id !== session.id))
        if (selectedCodexImportSessionId === session.id) {
            setSelectedCodexImportSessionId(null)
        }
    }, [codexImportMachineId, machineId, props.api, selectedCodexImportSessionId])

    const loadCodexImportSessions = useCallback(async () => {
        if (agent !== 'codex' || !machineId) return
        setIsLoadingCodexImportSessions(true)
        setCodexImportError(null)
        try {
            const result = await props.api.getCodexSessions(trimmedDirectory || null, machineId)
            setCodexImportSessions(result.sessions)
            setCodexImportMachineId(result.machineId ?? machineId)
            setSelectedCodexImportSessionId((current) => current && result.sessions.some((session) => session.id === current) ? current : null)
        } catch (e) {
            setCodexImportSessions([])
            setCodexImportMachineId(null)
            setSelectedCodexImportSessionId(null)
            setCodexImportError(apiErrorMessage(e, t('codexSync.failed.body')))
        } finally {
            setIsLoadingCodexImportSessions(false)
        }
    }, [agent, machineId, props.api, trimmedDirectory, t])

    // Keep the inline selection consistent with the loaded session list:
    // a refresh that drops or errors clears the stale pick.
    useEffect(() => {
        setSelectedPiImportSessionId((current) => current && piImport.sessions.some((session) => session.id === current) ? current : null)
    }, [piImport.sessions])

    const formatPiImportError = useCallback((code?: string, message?: string): string => {
        if (code === 'transcript_diverged') return t('piImport.error.diverged')
        if (code === 'already_in_hapi') return t('piImport.error.alreadyImported')
        if (code === 'session_active') return t('piImport.error.active')
        return message?.trim() || t('piImport.failed.body')
    }, [t])

    // Keep the inline selection consistent with the loaded session list:
    // a refresh that drops or errors clears the stale pick.
    useEffect(() => {
        setSelectedOpencodeImportSessionId((current) => current && opencodeImport.sessions.some((session) => session.id === current) ? current : null)
    }, [opencodeImport.sessions])

    // Keep the inline selection consistent with the loaded session list:
    // a refresh that drops or errors clears the stale pick.
    useEffect(() => {
        setSelectedClaudeImportSessionId((current) => current && claudeImport.sessions.some((session) => session.id === current) ? current : null)
    }, [claudeImport.sessions])

    useEffect(() => {
        setSelectedCursorImportSessionId((current) => current && cursorImport.sessions.some((session) => session.id === current) ? current : null)
    }, [cursorImport.sessions])

    const formatClaudeImportError = useCallback((code?: string, message?: string): string => {
        if (code === 'transcript_diverged') return t('claudeImport.error.diverged')
        if (code === 'already_in_hapi') return t('claudeImport.error.alreadyImported')
        if (code === 'session_active') return t('claudeImport.error.active')
        return message?.trim() || t('claudeImport.failed.body')
    }, [t])

    const formatCursorImportError = useCallback((code?: string, message?: string): string => {
        if (!code) return message?.trim() || t('cursorImport.failed.body')
        const key = `cursorImport.error.${code}` as const
        const localized = t(key)
        if (localized !== key) return localized
        return message?.trim() || t('cursorImport.failed.body')
    }, [t])

    const formatOpencodeImportError = useCallback((code?: string, message?: string): string => {
        if (code === 'transcript_diverged') return t('opencodeSync.error.diverged')
        if (code === 'already_in_hapi') return t('opencodeSync.error.alreadyImported')
        if (code === 'session_active') return t('opencodeSync.error.active')
        return message?.trim() || t('opencodeSync.failed.body')
    }, [t])

    const normalizeCodexScriptError = useCallback((message: string | null | undefined, fallback: string): string => {
        const raw = (message ?? '').trim()
        if (!raw) return fallback
        if (/执行超时|timed\s*out|timeout/i.test(raw)) return t('codexSync.error.timeout')
        if (/当前会话仍处于活跃状态，请等待会话结束后重试|Active Hapi process already has this Codex thread/i.test(raw)) {
            return t('codexSync.error.active')
        }
        if (/未安装\/找不到codex客户端|unable to find codex launcher|找不到.*codex/i.test(raw)) {
            return t('codexSync.restart.failed.notFound')
        }
        return raw
    }, [t])

    const formatCodexImportFailure = useCallback((reason: string): string => {
        if (
            reason === t('codexSync.error.timeout')
            || reason === t('codexSync.error.active')
            || reason === t('codexSync.restart.failed.notFound')
        ) {
            return reason
        }
        return t('codexSync.failed.bodyWithReason', { reason })
    }, [t])

    const handleRestartCodexDesktop = useCallback(async () => {
        setIsRestartingCodexDesktop(true)
        try {
            const status = await props.api.getCodexDesktopStatus()
            if (!status.codexClientAvailable) throw new Error(t('codexSync.restart.failed.notFound'))

            const result = await props.api.restartCodexDesktop()
            if (!result.success) {
                throw new Error(normalizeCodexScriptError(result.error, t('codexSync.restart.failed.body')))
            }
            addToast({
                title: t('codexSync.restart.started.title'),
                body: t('codexSync.restart.started.body'),
                sessionId: '',
                url: ''
            })
        } catch (restartError) {
            addToast({
                title: t('codexSync.restart.failed.title'),
                body: normalizeCodexScriptError(
                    restartError instanceof Error ? restartError.message : null,
                    t('codexSync.restart.failed.body')
                ),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsRestartingCodexDesktop(false)
        }
    }, [addToast, normalizeCodexScriptError, props.api, t])

    const closeDuplicateMergeDialog = useCallback(() => {
        setIsDuplicateMergeConfirmOpen(false)
        setPendingDuplicateSessionIds([])
        setPendingDuplicateHapiSessionIds([])
        setDuplicateSessionGroups([])
    }, [])

    const handleBulkImportCodexSessions = useCallback(async (sessionIds: string[]) => {
        if (isBulkImportingCodexSessions || isLoadingCodexImportSessions) return

        setIsBulkImportingCodexSessions(true)
        try {
            const result = await props.api.syncCodexSession({
                sessionIds,
                cwd: trimmedDirectory || null,
                machineId: codexImportMachineId ?? machineId
            })
            if (!result.success) {
                throw new Error(normalizeCodexScriptError(result.error, t('codexSync.failed.body')))
            }

            markCodexSessionsImported(sessionIds)
            setSelectedCodexImportSessionId((current) =>
                clearBatchImportedCodexSelection(current, sessionIds)
            )
            setIsCodexImportDialogOpen(false)
            addToast({
                title: t('codexSync.success.title'),
                body: t('codexSync.success.body', { n: result.syncedCount ?? sessionIds.length }),
                sessionId: '',
                url: ''
            })
            await refetchSessions()

            closeDuplicateMergeDialog()
            setPendingDuplicateHapiSessionIds(result.hapiSessionIds ?? [])
            try {
                const duplicateResult = await props.api.getCodexDuplicateSessions({ sessionIds })
                if (!duplicateResult.success) {
                    throw new Error(normalizeCodexScriptError(
                        duplicateResult.error,
                        t('codexSync.duplicates.detect.failed.body')
                    ))
                }
                if (duplicateResult.duplicates.length > 0) {
                    setPendingDuplicateSessionIds(sessionIds)
                    setPendingDuplicateHapiSessionIds(result.hapiSessionIds ?? [])
                    setDuplicateSessionGroups(duplicateResult.duplicates)
                    setIsDuplicateMergeConfirmOpen(true)
                }
            } catch (duplicateError) {
                addToast({
                    title: t('codexSync.duplicates.detect.failed.title'),
                    body: normalizeCodexScriptError(
                        duplicateError instanceof Error ? duplicateError.message : null,
                        t('codexSync.duplicates.detect.failed.body')
                    ),
                    sessionId: '',
                    url: ''
                })
            }
        } catch (importError) {
            const reason = normalizeCodexScriptError(
                importError instanceof Error ? importError.message : null,
                t('dialog.error.default')
            )
            addToast({
                title: t('codexSync.failed.title'),
                body: formatCodexImportFailure(reason),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsBulkImportingCodexSessions(false)
        }
    }, [
        addToast,
        closeDuplicateMergeDialog,
        codexImportMachineId,
        formatCodexImportFailure,
        isBulkImportingCodexSessions,
        isLoadingCodexImportSessions,
        machineId,
        normalizeCodexScriptError,
        props.api,
        refetchSessions,
        t,
        trimmedDirectory
    ])

    const handleMergeDuplicateSessions = useCallback(async () => {
        if (isMergingDuplicateSessions || pendingDuplicateSessionIds.length === 0) return

        setIsMergingDuplicateSessions(true)
        try {
            const result = await props.api.mergeCodexDuplicateSessions({ sessionIds: pendingDuplicateSessionIds })
            if (!result.success) {
                throw new Error(normalizeCodexScriptError(result.error, t('codexSync.duplicates.merge.failed.body')))
            }
            addToast({
                title: t('codexSync.duplicates.merge.success.title'),
                body: t('codexSync.duplicates.merge.success.body'),
                sessionId: '',
                url: ''
            })
            const redirectSessionId = resolveCodexImportRedirectSessionId(
                result.merged,
                pendingDuplicateHapiSessionIds
            )
            closeDuplicateMergeDialog()
            await refetchSessions()
            if (redirectSessionId) props.onSuccess(redirectSessionId)
        } catch (mergeError) {
            addToast({
                title: t('codexSync.duplicates.merge.failed.title'),
                body: normalizeCodexScriptError(
                    mergeError instanceof Error ? mergeError.message : null,
                    t('codexSync.duplicates.merge.failed.body')
                ),
                sessionId: '',
                url: ''
            })
            throw mergeError
        } finally {
            setIsMergingDuplicateSessions(false)
        }
    }, [
        addToast,
        closeDuplicateMergeDialog,
        isMergingDuplicateSessions,
        normalizeCodexScriptError,
        pendingDuplicateHapiSessionIds,
        pendingDuplicateSessionIds,
        props.api,
        props.onSuccess,
        refetchSessions,
        t
    ])

    const handleBulkImportPiSessions = useCallback(async (sessionIds: string[]) => {
        if (isBulkImportingPiSessions || piImport.isLoading) return
        setIsBulkImportingPiSessions(true)
        try {
            const result = await props.api.importPiSessions({
                sessionIds,
                cwd: trimmedDirectory || null,
                machineId: piImport.machineId ?? machineId
            })
            const importedCount = result.results.filter((item) => item.hapiSessionId && !item.error).length
            const failed = result.results.filter((item) => item.error)
            if (importedCount > 0) {
                addToast({
                    title: t('piImport.success.title'),
                    body: t('piImport.success.body', { n: importedCount }),
                    sessionId: '',
                    url: ''
                })
                await refetchSessions()
                await piImport.refresh()
            }
            if (failed.length > 0) {
                const first = failed[0]!.error!
                addToast({
                    title: t('piImport.failed.title'),
                    body: t('piImport.failed.partial', {
                        failed: failed.length,
                        reason: formatPiImportError(first.code, first.message)
                    }),
                    sessionId: '',
                    url: ''
                })
                return
            }
            setIsPiImportDialogOpen(false)
            setSelectedPiImportSessionId(null)
        } catch (importError) {
            addToast({
                title: t('piImport.failed.title'),
                body: apiErrorMessage(importError, t('piImport.failed.body')),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsBulkImportingPiSessions(false)
        }
    }, [
        addToast,
        formatPiImportError,
        isBulkImportingPiSessions,
        machineId,
        piImport.isLoading,
        piImport.machineId,
        piImport.refresh,
        props.api,
        refetchSessions,
        t,
        trimmedDirectory
    ])

    const handleBulkImportOpencodeSessions = useCallback(async (sessionIds: string[]) => {
        if (isBulkImportingOpencodeSessions || opencodeImport.isLoading) return
        setIsBulkImportingOpencodeSessions(true)
        try {
            const result = await props.api.importOpencodeSessions({
                sessionIds,
                cwd: trimmedDirectory || null,
                machineId: opencodeImport.machineId ?? machineId
            })
            const importedCount = result.results.filter((item) => item.hapiSessionId && !item.error && (item.action === 'created' || (item.appended ?? 0) > 0)).length
            const failed = result.results.filter((item) => item.error)
            if (importedCount > 0) {
                addToast({
                    title: t('opencodeSync.success.title'),
                    body: t('opencodeSync.success.body', { n: importedCount }),
                    sessionId: '',
                    url: ''
                })
                await refetchSessions()
                await opencodeImport.refresh()
            }
            if (failed.length > 0) {
                const first = failed[0]!.error!
                addToast({
                    title: t('opencodeSync.failed.title'),
                    body: t('opencodeSync.failed.partial', {
                        failed: failed.length,
                        reason: formatOpencodeImportError(first.code, first.message)
                    }),
                    sessionId: '',
                    url: ''
                })
                return
            }
            setIsOpencodeImportDialogOpen(false)
            setSelectedOpencodeImportSessionId(null)
        } catch (importError) {
            addToast({
                title: t('opencodeSync.failed.title'),
                body: apiErrorMessage(importError, t('opencodeSync.failed.body')),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsBulkImportingOpencodeSessions(false)
        }
    }, [
        addToast,
        formatOpencodeImportError,
        isBulkImportingOpencodeSessions,
        machineId,
        opencodeImport.isLoading,
        opencodeImport.machineId,
        opencodeImport.refresh,
        props.api,
        refetchSessions,
        t,
        trimmedDirectory
    ])

    const handleBulkImportClaudeSessions = useCallback(async (sessionIds: string[]) => {
        if (isBulkImportingClaudeSessions || claudeImport.isLoading) return
        setIsBulkImportingClaudeSessions(true)
        try {
            const result = await props.api.importClaudeSessions({
                sessionIds,
                cwd: trimmedDirectory || null,
                machineId: claudeImport.machineId ?? machineId
            })
            const importedCount = result.results.filter((item) => item.hapiSessionId && !item.error && (item.action === 'created' || (item.appended ?? 0) > 0)).length
            const failed = result.results.filter((item) => item.error)
            if (importedCount > 0) {
                addToast({
                    title: t('claudeImport.success.title'),
                    body: t('claudeImport.success.body', { n: importedCount }),
                    sessionId: '',
                    url: ''
                })
                await refetchSessions()
                await claudeImport.refresh()
            }
            if (failed.length > 0) {
                const first = failed[0]!.error!
                addToast({
                    title: t('claudeImport.failed.title'),
                    body: t('claudeImport.failed.partial', {
                        failed: failed.length,
                        reason: formatClaudeImportError(first.code, first.message)
                    }),
                    sessionId: '',
                    url: ''
                })
                return
            }
            setIsClaudeImportDialogOpen(false)
            setSelectedClaudeImportSessionId(null)
        } catch (importError) {
            addToast({
                title: t('claudeImport.failed.title'),
                body: apiErrorMessage(importError, t('claudeImport.failed.body')),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsBulkImportingClaudeSessions(false)
        }
    }, [
        addToast,
        claudeImport.isLoading,
        claudeImport.machineId,
        claudeImport.refresh,
        formatClaudeImportError,
        isBulkImportingClaudeSessions,
        machineId,
        props.api,
        refetchSessions,
        t,
        trimmedDirectory
    ])

    const handleBulkImportCursorSessions = useCallback(async (sessionIds: string[]) => {
        if (isBulkImportingCursorSessions || cursorImport.isLoading) return
        setIsBulkImportingCursorSessions(true)
        try {
            const result = await props.api.importCursorSessions({
                sessionIds,
                cwd: trimmedDirectory || null,
                machineId: cursorImport.machineId ?? machineId
            })
            const importedCount = result.results.filter((item) => item.hapiSessionId && !item.error && item.action === 'created').length
            const failed = result.results.filter((item) => item.error)
            if (importedCount > 0) {
                addToast({
                    title: t('cursorImport.success.title'),
                    body: t('cursorImport.success.body', { n: importedCount }),
                    sessionId: '',
                    url: ''
                })
                await refetchSessions()
                await cursorImport.refresh()
            }
            if (failed.length > 0) {
                const first = failed[0]!.error!
                addToast({
                    title: t('cursorImport.failed.title'),
                    body: t('cursorImport.failed.partial', {
                        failed: failed.length,
                        reason: formatCursorImportError(first.code, first.message)
                    }),
                    sessionId: '',
                    url: ''
                })
                return
            }
            setIsCursorImportDialogOpen(false)
            setSelectedCursorImportSessionId(null)
        } catch (importError) {
            addToast({
                title: t('cursorImport.failed.title'),
                body: apiErrorMessage(importError, t('cursorImport.failed.body')),
                sessionId: '',
                url: ''
            })
        } finally {
            setIsBulkImportingCursorSessions(false)
        }
    }, [
        addToast,
        cursorImport.isLoading,
        cursorImport.machineId,
        cursorImport.refresh,
        formatCursorImportError,
        isBulkImportingCursorSessions,
        machineId,
        props.api,
        refetchSessions,
        t,
        trimmedDirectory
    ])

    const selectedCodexImportSession = useMemo(
        () => codexImportSessions.find((session) => session.id === selectedCodexImportSessionId) ?? null,
        [codexImportSessions, selectedCodexImportSessionId]
    )
    const selectedPiImportSession = useMemo(
        () => piImport.sessions.find((session) => session.id === selectedPiImportSessionId) ?? null,
        [piImport.sessions, selectedPiImportSessionId]
    )
    const selectedOpencodeImportSession = useMemo(
        () => opencodeImport.sessions.find((session) => session.id === selectedOpencodeImportSessionId) ?? null,
        [opencodeImport.sessions, selectedOpencodeImportSessionId]
    )
    const selectedClaudeImportSession = useMemo(
        () => claudeImport.sessions.find((session) => session.id === selectedClaudeImportSessionId) ?? null,
        [claudeImport.sessions, selectedClaudeImportSessionId]
    )
    const selectedCursorImportSession = useMemo(
        () => cursorImport.sessions.find((session) => session.id === selectedCursorImportSessionId) ?? null,
        [cursorImport.sessions, selectedCursorImportSessionId]
    )
    // Pi history import reopens the native session as-is; the launch-only
    // model/effort controls would silently not apply, so hide them.
    const showPiLaunchConfig = agent !== 'pi' || !selectedPiImportSession

    const handleAgentChange = useCallback((newAgent: AgentType) => {
        preserveRestoredDraftRef.current = false
        editedAgentRef.current = true
        pendingCursorBaseRef.current = null
        setAgent(newAgent)
    }, [])

    const handleCursorBaseChange = useCallback((baseKey: string) => {
        if (baseKey === 'auto') {
            pendingCursorBaseRef.current = null
            rememberModelChoice('auto', 'auto')
            setCursorSelectedBase('auto')
            setModel('auto')
            return
        }
        setCursorSelectedBase(baseKey)
        if (cursorModelsState.isLoading || cursorPicker.catalog.variantsByBase.size === 0) {
            rememberModelChoice('auto', baseKey)
            pendingCursorBaseRef.current = baseKey
            return
        }
        pendingCursorBaseRef.current = null
        const wireId = resolveWireIdForBaseChange(baseKey, cursorPicker.catalog, model) ?? 'auto'
        rememberModelChoice(wireId, baseKey)
        setModel(wireId)
    }, [cursorModelsState.isLoading, cursorPicker.catalog, model, rememberModelChoice])

    const handleCursorEffortChange = useCallback((wireId: string) => {
        const baseKey = cursorSelectedBase !== 'auto' ? cursorSelectedBase : cursorPicker.baseKey
        if (wireId !== 'auto' && baseKey && !isCursorEffortWireAllowed(wireId, cursorPicker.catalog, baseKey)) return
        rememberModelChoice(wireId, baseKey ?? 'auto')
        setModel(wireId)
    }, [cursorPicker.catalog, cursorPicker.baseKey, cursorSelectedBase, rememberModelChoice])

    const handleSelectCodexImportSession = useCallback((session: CodexLocalSessionSummary) => {
        setSelectedCodexImportSessionId(session.id)
        if (session.cwd?.trim()) {
            setDirectory(session.cwd.trim())
        }
    }, [])

    const handleSelectPiImportSession = useCallback((session: LocalSessionListItem) => {
        setSelectedPiImportSessionId(session.id)
        if (session.cwd?.trim()) setDirectory(session.cwd.trim())
    }, [])

    const handleSelectOpencodeImportSession = useCallback((session: LocalSessionListItem) => {
        setSelectedOpencodeImportSessionId(session.id)
        if (session.cwd?.trim()) setDirectory(session.cwd.trim())
    }, [])

    const handleSelectClaudeImportSession = useCallback((session: LocalSessionListItem) => {
        setSelectedClaudeImportSessionId(session.id)
        if (session.cwd?.trim()) setDirectory(session.cwd.trim())
    }, [])

    const handleSelectCursorImportSession = useCallback((session: LocalSessionListItem) => {
        setSelectedCursorImportSessionId(session.id)
        if (session.cwd?.trim()) setDirectory(session.cwd.trim())
    }, [])

    function selectProject(target: ProjectFolder, start: boolean) {
        if (start || target.path !== trimmedDirectory || target.machineId !== machineId) {
            setSelectedCodexImportSessionId(null)
            setSelectedPiImportSessionId(null)
            setSelectedOpencodeImportSessionId(null)
            setSelectedClaudeImportSessionId(null)
            setSelectedCursorImportSessionId(null)
        }
        if (target.machineId !== machineId) {
            preserveRestoredDraftRef.current = false
            editedPermissionRef.current = false
            editedModelRef.current = false
            setCodexImportSessions([])
            setCodexImportMachineId(null)
            pendingCursorBaseRef.current = null
            setGrokPermissionMode('default')
            setMachineId(target.machineId)
        }
        setDirectory(target.path)
        setDirectoryCreationConfirmed(false)
        setError(null)
        if (start) {
            setPendingLaunch({ target, phase: 'checking' })
        }
    }

    function handleFolderPickerConfirm(path: string, pickedMachineId: string | null) {
        if (!pickedMachineId) return
        selectProject({ machineId: pickedMachineId, path: sanitizeUserPathInput(path) }, Boolean(folderPicker?.startOnConfirm))
        setFolderPicker(null)
    }

    const sendInitialPromptIfNeeded = useCallback(async (sessionId: string) => {
        const trimmedPrompt = initialPrompt.trim()
        if (!trimmedPrompt) {
            return
        }
        try {
            await props.api.sendMessage(sessionId, trimmedPrompt)
        } catch (sendError) {
            saveDraft(sessionId, trimmedPrompt)
            addToast({
                title: t('dialog.error.default'),
                body: apiErrorMessage(sendError, t('dialog.error.default')),
                sessionId,
                url: ''
            })
        }
    }, [addToast, initialPrompt, props.api, t])

    async function handleCreate(target: ProjectFolder, validation?: MachinePathsExistsResponse) {
        if (target.machineId !== machineId || target.path !== trimmedDirectory || createInFlightRef.current) return
        if (hubDefaultsPending) return

        createInFlightRef.current = true
        setIsCreating(true)
        setError(null)
        try {
            if (!selectedAgentAvailable) {
                haptic.notification('error')
                setError(t('newSession.agentUnavailable'))
                return
            }
            const existsResult = validation ?? await checkPathsExists([target.path])
            if (existsResult.outsideWorkspaceRoots?.includes(trimmedDirectory)) {
                haptic.notification('error')
                setError(t('newSession.directoryOutsideWorkspaceRoots'))
                return
            }
            const directoryExists = existsResult.exists[trimmedDirectory]

            if (sessionType === 'worktree' && directoryExists === false) {
                haptic.notification('error')
                setError(t('session.directoryMissingWorktree'))
                return
            }

            if (sessionType === 'simple' && directoryExists === false && !directoryCreationConfirmed) {
                setDirectoryCreationConfirmed(true)
                return
            }

            if (
                agent === 'cursor'
                && cursorPicker.mode === 'dual'
                && cursorBaseSelectValue !== 'auto'
                && cursorVariantOptions.length > 1
                && !cursorVariantOptions.some((option) => option.value === model)
            ) {
                haptic.notification('error')
                setError(t('newSession.model.selectVariant'))
                return
            }

            const resolvedModel = agent === 'opencode'
                ? (opencodeSelectedModel ?? undefined)
                : agent === 'agy'
                    ? (agySelectedModel ?? undefined)
                    : agent === 'dsh'
                        ? (dshSelectedModel ?? undefined)
                        : agent === 'cursor'
                        ? (model === 'auto' || !model ? 'auto' : model)
                        : (model !== 'auto' ? model : undefined)
            const resolvedEffort = (agent === 'claude' || agent === 'grok' || agent === 'pi'
                || (agent === 'agy' && agySelectedModel !== null
                    && (!agySelectedChoice || agySelectedChoice.supportedEfforts.some((level) => level === effort)))) && effort !== 'auto'
                ? effort
                : undefined
            const resolvedModelReasoningEffort = (agent === 'codex' || agent === 'opencode') && modelReasoningEffort !== 'default'
                ? modelReasoningEffort
                : undefined
            const preferredLaunchSettings = {
                model: agent === 'agy'
                    ? (agySelectedModel ?? 'auto')
                    : agent === 'dsh'
                        ? (dshSelectedModel ?? 'auto')
                        : agent === 'opencode'
                        ? (opencodeSelectedModel ?? 'auto')
                        : model,
                cursorSelectedBase,
                effort,
                modelReasoningEffort,
                ...(agent === 'codex' && showCodexFastMode ? { serviceTier } : {}),
                ...(usesSharedPermissionMode ? { permissionMode: nativePermissionMode } : {})
            }
            const resolvedServiceTier = agent === 'codex' && showCodexFastMode
                ? serviceTier
                : undefined
            const resolvedCollaborationMode = agent === 'codex' && collaborationMode !== 'default'
                ? collaborationMode
                : undefined

            const openSession = async (sessionId: string) => {
                haptic.notification('success')
                savePreferredLaunchSettings(target.machineId, agent, preferredLaunchSettings)
                clearNewSessionFormDraft()
                setLastUsedMachineId(target.machineId)
                addRecentPath(target.machineId, target.path)
                await sendInitialPromptIfNeeded(sessionId)
                props.onSuccess(sessionId)
            }

            if (agent === 'codex' && selectedCodexImportSession) {
                setIsImportingCodexSession(true)
                const result = await props.api.syncCodexSession({
                    sessionIds: [selectedCodexImportSession.id],
                    cwd: selectedCodexImportSession.cwd ?? trimmedDirectory,
                    machineId: codexImportMachineId ?? machineId,
                    model: resolvedModel ?? null,
                    modelReasoningEffort: resolvedModelReasoningEffort ?? null,
                    serviceTier: resolvedServiceTier,
                    collaborationMode: resolvedCollaborationMode ?? 'default',
                    yolo: nativePermissionMode === 'yolo'
                })
                if (result.success) {
                    const importedSessionId = result.hapiSessionIds?.[0]
                    if (!importedSessionId) {
                        throw new Error('Imported session id missing')
                    }
                    // 中文注释：Codex transcript 导入只会创建 Hapi 记录，不会自动启动 agent。
                    // 这里立刻 resume，避免进入会话页时先看到离线，等首条消息才触发启动。
                    const resumedSessionId = await props.api.resumeSession(
                        importedSessionId,
                        nativePermissionMode !== 'default'
                            ? { permissionMode: nativePermissionMode }
                            : undefined
                    )
                    markCodexSessionsImported([selectedCodexImportSession.id])
                    await openSession(resumedSessionId)
                    return
                }
                setIsImportingCodexSession(false)
                haptic.notification('error')
                setError(result.error || result.message || t('codexSync.failed.body'))
                return
            }

            if (agent === 'pi' && selectedPiImportSession) {
                setIsImportingPiSession(true)
                const result = await props.api.importPiSessions({
                    sessionIds: [selectedPiImportSession.id],
                    cwd: selectedPiImportSession.cwd ?? trimmedDirectory,
                    machineId: piImport.machineId ?? machineId
                })
                const imported = result.results.find((item) => item.piSessionId === selectedPiImportSession.id)
                if (imported?.error) {
                    setIsImportingPiSession(false)
                    haptic.notification('error')
                    setError(formatPiImportError(imported.error.code, imported.error.message))
                    return
                }
                if (!imported?.hapiSessionId) throw new Error(result.error || t('piImport.failed.body'))
                const reopened = await props.api.reopenSession(imported.hapiSessionId)
                await openSession(reopened.sessionId)
                return
            }

            if (agent === 'opencode' && selectedOpencodeImportSession) {
                setIsImportingOpencodeSession(true)
                const result = await props.api.importOpencodeSessions({
                    sessionIds: [selectedOpencodeImportSession.id],
                    cwd: selectedOpencodeImportSession.cwd ?? trimmedDirectory,
                    machineId: opencodeImport.machineId ?? machineId,
                    model: resolvedModel ?? null,
                    modelReasoningEffort: resolvedModelReasoningEffort ?? null,
                    permissionMode: nativePermissionMode
                })
                const imported = result.results.find((item) => item.opencodeSessionId === selectedOpencodeImportSession.id)
                if (imported?.error) {
                    setIsImportingOpencodeSession(false)
                    haptic.notification('error')
                    setError(formatOpencodeImportError(imported.error.code, imported.error.message))
                    return
                }
                if (!imported?.hapiSessionId) throw new Error(result.error || t('opencodeSync.failed.body'))
                const reopened = await props.api.reopenSession(imported.hapiSessionId)
                await openSession(reopened.sessionId)
                return
            }

            if (agent === 'claude' && selectedClaudeImportSession) {
                setIsImportingClaudeSession(true)
                // The reopen launches with the persisted session config, so the
                // form's selections go through the import first.
                const result = await props.api.importClaudeSessions({
                    sessionIds: [selectedClaudeImportSession.id],
                    cwd: selectedClaudeImportSession.cwd ?? trimmedDirectory,
                    machineId: claudeImport.machineId ?? machineId,
                    model: resolvedModel ?? null,
                    effort: resolvedEffort ?? null,
                    permissionMode: nativePermissionMode
                })
                const imported = result.results.find((item) => item.claudeSessionId === selectedClaudeImportSession.id)
                if (imported?.error) {
                    setIsImportingClaudeSession(false)
                    haptic.notification('error')
                    setError(formatClaudeImportError(imported.error.code, imported.error.message))
                    return
                }
                if (!imported?.hapiSessionId) throw new Error(result.error || t('claudeImport.failed.body'))
                const reopened = await props.api.reopenSession(imported.hapiSessionId)
                await openSession(reopened.sessionId)
                return
            }

            if (agent === 'cursor' && selectedCursorImportSession) {
                setIsImportingCursorSession(true)
                const result = await props.api.importCursorSessions({
                    sessionIds: [selectedCursorImportSession.id],
                    cwd: selectedCursorImportSession.cwd ?? trimmedDirectory,
                    machineId: cursorImport.machineId ?? machineId
                })
                const imported = result.results.find((item) => item.cursorSessionId === selectedCursorImportSession.id)
                if (imported?.error) {
                    setIsImportingCursorSession(false)
                    haptic.notification('error')
                    setError(formatCursorImportError(imported.error.code, imported.error.message))
                    return
                }
                if (!imported?.hapiSessionId) throw new Error(result.error || t('cursorImport.failed.body'))
                const reopened = await props.api.reopenSession(imported.hapiSessionId)
                await openSession(reopened.sessionId)
                return
            }

            const result = await spawnSession({
                machineId: target.machineId,
                directory: target.path,
                agent,
                model: resolvedModel,
                effort: resolvedEffort,
                modelReasoningEffort: resolvedModelReasoningEffort,
                yolo: agent === 'dsh' || usesNativeSelect ? undefined : yoloMode,
                permissionMode: agent === 'grok'
                    ? grokPermissionMode
                    : usesSharedPermissionMode
                        ? nativePermissionMode
                        : undefined,
                sessionType,
                worktreeName: sessionType === 'worktree' ? (worktreeName.trim() || undefined) : undefined,
                serviceTier: resolvedServiceTier,
                collaborationMode: resolvedCollaborationMode,
                copilotAgentMode: agent === 'copilot' ? copilotAgentMode : undefined,
            })

            if (result.type === 'success') {
                await openSession(result.sessionId)
                return
            }

            haptic.notification('error')
            setError(result.message)
        } catch (e) {
            setIsImportingCodexSession(false)
            setIsImportingPiSession(false)
            setIsImportingOpencodeSession(false)
            setIsImportingClaudeSession(false)
            setIsImportingCursorSession(false)
            haptic.notification('error')
            setError(apiErrorMessage(e, t('dialog.error.default')))
        } finally {
            createInFlightRef.current = false
            setIsCreating(false)
        }
    }

    const isLaunchPreferenceValidationPending =
        (agent === 'codex'
            && (model !== 'auto' || modelReasoningEffort !== 'default')
            && codexModelsState.isLoading)
        || (agent === 'agy'
            && agySelectedModel !== null
            && agyModelsState.isLoading)
        || (agent === 'dsh'
            && dshSelectedModel !== null
            && dshModelsState.isLoading)
        || (agent === 'cursor'
            && (model !== 'auto' || cursorSelectedBase !== 'auto')
            && cursorModelsState.isLoading)
        || (agent === 'grok'
            && trimmedDirectory !== ''
            && (model !== 'auto' || effort !== 'auto')
            && (
                directoryExists === undefined
                || (directoryExists === true && grokModelsState.isLoading)
            ))
        || (agent === 'opencode'
            && trimmedDirectory !== ''
            && opencodeSelectedModel !== null
            && (
                directoryExists === undefined
                || (directoryExists === true && opencodeModelsState.isLoading)
            ))
        || (opencodeCatalogPending && modelReasoningEffort !== 'default')
        || (agent === 'copilot'
            && model !== 'auto'
            && (
                directoryExists === undefined
                || (directoryExists === true && copilotModelsState.isLoading)
            ))
        || (agent === 'kimi'
            && trimmedDirectory !== ''
            && model !== 'auto'
            && (
                directoryExists === undefined
                || (directoryExists === true && kimiModelsState.isLoading)
            ))
        || (agent === 'pi'
            && model !== 'auto'
            && piModelsState.isLoading)
    const fastModeSelectionPending = agent === 'codex'
        && serviceTier === 'fast'
        && codexModelsState.isLoading
    const canCreate = Boolean(
        selectedMachine
        && trimmedDirectory
        && !isFormDisabled
        && !missingWorktreeDirectory
        && !directoryOutsideWorkspaceRoots
        && !agentAvailability.isLoading
        && !agentAvailability.error
        && selectedAgentAvailable
        && !isLaunchPreferenceValidationPending
        && !fastModeSelectionPending
        && !hubDefaultsPending
    )

    const selectedMachineTitle = selectedMachine ? getMachineTitle(selectedMachine) : null

    const activeModelDisplayLabel = useMemo(() => {
        if (agent === 'dsh') {
            if (!dshSelectedModel) return null
            return dshModelsState.availableModels.find((entry) => entry.modelId === dshSelectedModel)?.name ?? dshSelectedModel
        }
        if (agent === 'agy') {
            if (!agySelectedModel) return null
            return agyModelChoices.find((choice) => choice.modelId === agySelectedModel)?.name ?? agySelectedModel
        }
        if (agent === 'opencode') {
            if (!opencodeSelectedModel || opencodeSelectedModel === 'auto') return null
            return opencodeModelsState.availableModels.find((entry) => entry.modelId === opencodeSelectedModel)?.name ?? opencodeSelectedModel
        }
        if (agent === 'cursor') {
            if (model === 'auto') return null
            const baseOption = cursorPicker.modelOptions.find((option) => option.value === (cursorPicker.mode === 'dual' ? cursorBaseSelectValue : model))
            if (baseOption && baseOption.value !== 'auto') return baseOption.label
            return model
        }
        if (model === 'auto') return null
        const catalogOptions = agent === 'codex'
            ? codexModelOptions
            : agent === 'grok'
                ? grokModelOptions
                : agent === 'copilot'
                    ? copilotModelOptions
                    : agent === 'kimi'
                        ? kimiModelOptions
                        : agent === 'pi'
                            ? (showPiLaunchConfig ? piModelOptions : [])
                            : agent === 'claude'
                                ? (claudeModelOptions ?? MODEL_OPTIONS.claude)
                                : MODEL_OPTIONS[agent]
        return catalogOptions.find((option) => option.value === model)?.label ?? model
    }, [
        agent,
        agyModelChoices,
        agySelectedModel,
        claudeModelOptions,
        codexModelOptions,
        copilotModelOptions,
        cursorBaseSelectValue,
        cursorPicker.mode,
        cursorPicker.modelOptions,
        dshModelsState.availableModels,
        dshSelectedModel,
        grokModelOptions,
        kimiModelOptions,
        model,
        opencodeModelsState.availableModels,
        opencodeSelectedModel,
        piModelOptions,
        showPiLaunchConfig,
    ])

    const hasAdvancedIndicator = effort !== 'auto'
        || modelReasoningEffort !== 'default'
        || (agent === 'codex' && (serviceTier !== 'standard' || collaborationMode !== 'default'))
        || (agent === 'copilot' && copilotAgentMode !== 'interactive')
        || (agent === 'grok' && grokPermissionMode !== 'default')
        || (usesSharedPermissionMode && nativePermissionMode !== resolvePermissionModeForFlavor('default', agent))
        || sessionType === 'worktree'
        || Boolean(
            selectedCodexImportSession
            || selectedPiImportSession
            || selectedOpencodeImportSession
            || selectedClaudeImportSession
            || selectedCursorImportSession
        )

    const recentProjects = useMemo(() => getRecentProjects(
        props.machines,
        machineId,
        sessions,
        getRecentPaths,
        (path) => pathExistence[path] === false || outsideWorkspaceRoots.has(path)
    ), [props.machines, machineId, sessions, getRecentPaths, pathExistence, outsideWorkspaceRoots])

    const suggestedProject = recentProjects.find((folder) => folder.machineId === machineId)
    useEffect(() => {
        if (!trimmedDirectory && props.initialDirectory === undefined && suggestedProject) {
            setDirectory(suggestedProject.path)
        }
    }, [props.initialDirectory, suggestedProject, trimmedDirectory])

    // A recent click can change the machine and its entire model/permission catalog.
    // Validate the target first, then launch from a render with the destination settings.
    const launchRecent = useEffectEvent((target: ProjectFolder, validation: MachinePathsExistsResponse) => {
        void handleCreate(target, validation)
    })
    const recentPathError = useEffectEvent((cause: unknown) => {
        setError(apiErrorMessage(cause, t('dialog.error.default')))
        haptic.notification('error')
    })
    useEffect(() => {
        if (pendingLaunch?.phase !== 'checking' || pendingLaunch.target.machineId !== machineId) return
        const { target } = pendingLaunch
        let cancelled = false
        void checkPathsExists([target.path]).then((validation) => {
            if (cancelled) return
            if (validation.exists[target.path] === undefined && !validation.outsideWorkspaceRoots?.includes(target.path)) {
                setPendingLaunch(null)
                recentPathError(null)
                return
            }
            setPendingLaunch({ target, phase: 'validated', validation })
        }, (cause: unknown) => {
            if (cancelled) return
            setPendingLaunch(null)
            recentPathError(cause)
        })
        return () => { cancelled = true }
    }, [pendingLaunch, machineId, checkPathsExists])

    useEffect(() => {
        if (!pendingLaunch) return
        const { target } = pendingLaunch
        if (!selectedMachine || target.machineId !== machineId || target.path !== trimmedDirectory) {
            setPendingLaunch(null)
            return
        }
        if (pendingLaunch.phase === 'checking') return
        if (agentAvailability.error || (!agentAvailability.isLoading && availableAgents.length === 0)) {
            setPendingLaunch(null)
            return
        }
        if (hubDefaultsPending || agentAvailability.isLoading || !selectedAgentAvailable || isFormBusy) return
        const folderExists = pendingLaunch.validation.exists[target.path]
            && !pendingLaunch.validation.outsideWorkspaceRoots?.includes(target.path)
        if (folderExists && (isLaunchPreferenceValidationPending || fastModeSelectionPending)) return
        if (pendingLaunch.phase === 'validated') {
            setPendingLaunch({ ...pendingLaunch, phase: 'ready' })
            return
        }
        setPendingLaunch(null)
        launchRecent(target, pendingLaunch.validation)
    }, [pendingLaunch, selectedMachine, machineId, trimmedDirectory, agentAvailability.error, agentAvailability.isLoading,
        availableAgents.length, selectedAgentAvailable, isLaunchPreferenceValidationPending, fastModeSelectionPending,
        hubDefaultsPending, isFormBusy])

    const isSubmitting = Boolean(
        pendingLaunch
        || isCreating
        || isPending
        || isImportingCodexSession
        || isImportingPiSession
        || isImportingOpencodeSession
        || isImportingClaudeSession
        || isImportingCursorSession
    )

    const canChooseToStart = Boolean(selectedMachine && !trimmedDirectory && !isFormDisabled && !hubDefaultsPending
        && !agentAvailability.isLoading && !agentAvailability.error && selectedAgentAvailable)
    function start() {
        if (machineId && canCreate) void handleCreate({ machineId, path: trimmedDirectory })
        else if (canChooseToStart) setFolderPicker({ machineId, focusSearch: true, startOnConfirm: true })
    }

    const handlePromptKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
        event.preventDefault()
        if (!event.repeat) start()
    }

    const modelControls = agent === 'dsh' ? (
        <ModelSelector
            agent={agent}
            model={dshSelectedModel ?? 'auto'}
            options={[
                { value: 'auto', label: 'Default' },
                ...dshModelsState.availableModels.map((entry) => ({
                    value: entry.modelId,
                    label: entry.name ?? entry.modelId
                }))
            ]}
            isDisabled={isFormDisabled}
            isLoading={dshModelsState.isLoading}
            error={dshModelsState.error
                ? `${t('newSession.model.loadFailed')}: ${dshModelsState.error}`
                : null}
            onModelChange={(value) => {
                rememberModelChoice(value)
                setDshSelectedModel(value === 'auto' ? null : value)
            }}
        />
    ) : agent === 'agy' ? (
        <AgyModelSelector
            machineId={machineId}
            isLoading={agyModelsState.isLoading}
            error={agyModelsState.error}
            warning={agyModelsState.warning}
            isFetching={agyModelsState.isFetching}
            availableModels={agyModelChoices}
            selectedModel={agySelectedModel}
            onModelChange={(modelId) => {
                rememberModelChoice(modelId)
                agyModelPickedByUserRef.current = modelId !== null
                setAgySelectedModel(modelId)
                const levels = agyModelChoices.find((choice) => choice.modelId === modelId)?.supportedEfforts ?? []
                if (!levels.some((level) => level === effort)) setEffort('auto')
            }}
            onRetry={agyModelsState.refetch}
        />
    ) : agent === 'opencode' ? (
        <OpencodeModelSelector
            cwd={trimmedDirectory}
            machineId={machineId}
            isLoading={opencodeModelsState.isLoading}
            error={opencodeModelsState.error}
            availableModels={opencodeModelsState.availableModels}
            currentModelId={opencodeModelsState.currentModelId}
            selectedModel={opencodeSelectedModel}
            onModelChange={(modelId) => {
                rememberModelChoice(modelId)
                setOpencodeSelectedModel(modelId)
            }}
            onRetry={opencodeModelsState.refetch}
        />
    ) : agent === 'cursor' ? (
        <>
            <ModelSelector
                agent={agent}
                model={cursorPicker.mode === 'dual' ? cursorBaseSelectValue : model}
                options={cursorPicker.modelOptions}
                isDisabled={cursorModelPickersDisabled}
                isLoading={cursorModelsState.isLoading}
                error={cursorModelsState.error
                    ? `${t('newSession.model.loadFailed')}: ${cursorModelsState.error}`
                    : null}
                onModelChange={(value) => {
                    if (cursorPicker.mode === 'dual') {
                        handleCursorBaseChange(value)
                        return
                    }
                    const base = value === 'auto' ? 'auto' : resolveCursorBaseFromWire(value, cursorPicker.catalog)
                    rememberModelChoice(value, base)
                    setModel(value)
                    setCursorSelectedBase(base)
                }}
            />
            {showCursorVariantPicker ? (
                <ModelSelector
                    agent={agent}
                    model={cursorEffortSelectValue}
                    label={t('misc.variant')}
                    options={cursorVariantSelectOptions}
                    isDisabled={cursorModelPickersDisabled}
                    isLoading={cursorModelsState.isLoading}
                    onModelChange={handleCursorEffortChange}
                />
            ) : null}
            {cursorModelsUnavailable ? (
                <div className="px-3 pb-3 text-xs text-[var(--app-hint)]">
                    {t('newSession.model.cursorUnavailable')}
                </div>
            ) : null}
        </>
    ) : (
        <ModelSelector
            agent={agent}
            model={model}
            options={
                agent === 'codex'
                    ? codexModelOptions
                    : agent === 'grok'
                        ? grokModelOptions
                        : agent === 'copilot'
                            ? copilotModelOptions
                            : agent === 'kimi'
                                ? kimiModelOptions
                                : agent === 'pi'
                                    ? (showPiLaunchConfig ? piModelOptions : undefined)
                                    : claudeModelOptions
            }
            isDisabled={
                isFormDisabled
                || (agent === 'codex' && Boolean(codexModelsState.error))
                || (agent === 'grok' && Boolean(grokModelsState.error))
                || (agent === 'copilot' && Boolean(copilotModelsState.error))
                || (agent === 'kimi' && Boolean(kimiModelsState.error))
                || (agent === 'pi' && Boolean(piModelsState.error))
            }
            isLoading={(agent === 'codex' && codexModelsState.isLoading)
                || (agent === 'grok' && grokModelsState.isLoading)
                || (agent === 'copilot' && copilotModelsState.isLoading)
                || (agent === 'kimi' && kimiModelsState.isLoading)
                || (agent === 'pi' && piModelsState.isLoading)}
            error={agent === 'codex' && codexModelsState.error
                ? `${t('newSession.model.loadFailed')}: ${codexModelsState.error}`
                : agent === 'grok' && grokModelsState.error
                    ? `${t('newSession.model.loadFailed')}: ${grokModelsState.error}`
                    : agent === 'copilot' && copilotModelsState.error
                        ? `${t('newSession.model.loadFailed')}: ${copilotModelsState.error}`
                        : agent === 'kimi' && kimiModelsState.error
                            ? `${t('newSession.model.loadFailed')}: ${kimiModelsState.error}`
                            : agent === 'pi' && piModelsState.error
                                ? `${t('newSession.model.loadFailed')}: ${piModelsState.error}`
                                : null}
            onModelChange={(value) => {
                rememberModelChoice(value)
                setModel(value)
            }}
        />
    )

    return (
        <div className="mx-auto flex min-h-full w-full max-w-[780px] flex-col items-center justify-center px-4 py-8 sm:py-14">
            <h1 className="mb-6 text-center text-2xl font-semibold tracking-tight text-[var(--app-fg)] sm:text-3xl">
                {t('newSession.heroTitle')}
            </h1>

            <div className="w-full rounded-2xl border border-[var(--app-border)] bg-[var(--app-secondary-bg)] shadow-md transition-colors focus-within:border-[var(--app-link)]/60">
                <textarea
                    value={initialPrompt}
                    onChange={(event) => setInitialPrompt(event.target.value)}
                    onKeyDown={handlePromptKeyDown}
                    placeholder={t('newSession.promptPlaceholder')}
                    aria-label={t('newSession.heroTitle')}
                    data-testid="initial-prompt-input"
                    disabled={isFormDisabled}
                    rows={3}
                    className="min-h-[84px] max-h-[240px] w-full resize-none bg-transparent px-4 pt-4 pb-2 text-base sm:px-5 text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none disabled:opacity-50"
                />
                <div className="px-4 pb-3 text-xs sm:px-5 text-[var(--app-hint)]">
                    {t('newSession.promptSubhint')}
                </div>

                <div className="rounded-b-2xl border-t border-[var(--app-divider)] bg-[var(--app-subtle-bg)] px-3 py-2.5">
                    <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 sm:flex">
                        <button
                            type="button"
                            data-testid="folder-picker-trigger"
                            onClick={() => setFolderPicker({ machineId: defaultPickerMachine, focusSearch: false, startOnConfirm: false })}
                            disabled={isFormDisabled || !defaultPickerMachine}
                            title={trimmedDirectory || t('newSession.chooseFolder')}
                            className="col-span-3 inline-flex min-h-9 min-w-0 max-w-full items-center justify-self-start gap-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-2.5 py-1.5 text-xs font-medium text-[var(--app-fg)] transition-colors hover:bg-[var(--app-subtle-bg)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:pointer-events-none disabled:opacity-50"
                        >
                            <FolderIcon className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                            <span className="max-w-[180px] truncate sm:max-w-[220px]">
                                {trimmedDirectory
                                    ? getFriendlyFolderName(trimmedDirectory)
                                    : t('newSession.noFolderSelected')}
                            </span>
                            {selectedMachineTitle ? (
                                <span className="max-w-[100px] truncate rounded bg-[var(--app-subtle-bg)] px-1.5 py-0.5 text-[10px] font-normal text-[var(--app-hint)]">
                                    {selectedMachineTitle}
                                </span>
                            ) : null}
                            <ChevronDownIcon className="h-3 w-3 shrink-0 text-[var(--app-hint)]" />
                        </button>

                        <AgentModelPopover
                            agent={agent}
                            agentLabel={getFlavorLabel(agent)}
                            modelLabel={activeModelDisplayLabel ?? t('newSession.model.default')}
                            disabled={isFormDisabled}
                        >
                            <AgentSelector
                                agent={agent}
                                agents={agentOptions}
                                isDisabled={isFormDisabled || agentAvailability.isLoading || Boolean(agentAvailability.error)}
                                onAgentChange={handleAgentChange}
                            />
                            {modelControls}
                        </AgentModelPopover>

                        <AdvancedSettingsPopover
                            hasIndicator={hasAdvancedIndicator}
                            disabled={isFormDisabled}
                        >
                            {showPiLaunchConfig ? (
                                <EffortField
                                    agent={agent}
                                    effort={effort}
                                    onEffortChange={setEffort}
                                    reasoningEffort={modelReasoningEffort}
                                    onReasoningEffortChange={setModelReasoningEffort}
                                    isDisabled={isFormDisabled || (agent === 'codex' && codexModelsState.isLoading)}
                                    grokOptions={agent === 'grok' ? grokEffortOptions : undefined}
                                    agyOptions={agyEffortOptions}
                                    claudeOptions={claudeEffortOptions}
                                    codexReasoningOptions={agent === 'codex' ? codexReasoningEffortOptions : undefined}
                                    opencodeVariantOptions={agent === 'opencode' ? opencodeVariantOptions : undefined}
                                    piSelectedModel={agent === 'pi' ? piSelectedModel : null}
                                />
                            ) : null}
                            <PermissionField
                                agent={agent}
                                nativeValue={agent === 'grok' ? grokPermissionMode : nativePermissionMode}
                                yoloMode={yoloMode}
                                autoPermissionModeSupported={agent === 'grok' ? grokModelsState.autoPermissionModeSupported : null}
                                isDisabled={isFormDisabled}
                                onNativeChange={(mode) => {
                                    editedPermissionRef.current = true
                                    if (agent === 'grok') {
                                        setGrokPermissionMode(mode as PermissionModeOf<typeof Flavors.grok>)
                                    } else {
                                        setNativePermissionMode(mode)
                                    }
                                }}
                                onYoloToggle={(value) => {
                                    editedPermissionRef.current = true
                                    setYoloMode(value)
                                    savePreferredYoloMode(value)
                                }}
                            />
                            <SessionTypeSelector
                                sessionType={sessionType}
                                worktreeName={worktreeName}
                                worktreeInputRef={worktreeInputRef}
                                isDisabled={isFormDisabled}
                                onSessionTypeChange={setSessionType}
                                onWorktreeNameChange={setWorktreeName}
                            />
                            <CollaborationModeSelector
                                agent={agent}
                                value={collaborationMode}
                                isDisabled={isFormDisabled}
                                onChange={setCollaborationMode}
                            />
                            <CopilotAgentModeSelector
                                agent={agent}
                                value={copilotAgentMode}
                                isDisabled={isFormDisabled}
                                onChange={setCopilotAgentMode}
                            />
                            <FastModeSelector
                                visible={showCodexFastMode}
                                value={serviceTier}
                                isDisabled={isFormDisabled}
                                onChange={setServiceTier}
                            />
                            {agent === 'codex' ? (
                                <CodexImportActions
                                    selectedSession={selectedCodexImportSession}
                                    isLoading={isLoadingCodexImportSessions}
                                    isDisabled={isFormDisabled}
                                    error={codexImportError}
                                    onChooseHistory={() => {
                                        setIsCodexImportDialogOpen(true)
                                        void loadCodexImportSessions()
                                    }}
                                    onClear={() => setSelectedCodexImportSessionId(null)}
                                />
                            ) : null}
                            {agent === 'pi' ? (
                                <PiImportActions
                                    selectedSession={selectedPiImportSession}
                                    isLoading={piImport.isLoading}
                                    isDisabled={isFormDisabled}
                                    error={piImport.error}
                                    onChooseHistory={() => {
                                        setIsPiImportDialogOpen(true)
                                        void piImport.refresh()
                                    }}
                                    onClear={() => setSelectedPiImportSessionId(null)}
                                />
                            ) : null}
                            {agent === 'opencode' ? (
                                <OpencodeImportActions
                                    selectedSession={selectedOpencodeImportSession}
                                    isLoading={opencodeImport.isLoading}
                                    isDisabled={isFormDisabled}
                                    error={opencodeImport.error}
                                    onChooseHistory={() => {
                                        setIsOpencodeImportDialogOpen(true)
                                        void opencodeImport.refresh()
                                    }}
                                    onClear={() => setSelectedOpencodeImportSessionId(null)}
                                />
                            ) : null}
                            {agent === 'claude' ? (
                                <ClaudeImportActions
                                    selectedSession={selectedClaudeImportSession}
                                    isLoading={claudeImport.isLoading}
                                    isDisabled={isFormDisabled}
                                    error={claudeImport.error}
                                    onChooseHistory={() => {
                                        setIsClaudeImportDialogOpen(true)
                                        void claudeImport.refresh()
                                    }}
                                    onClear={() => setSelectedClaudeImportSessionId(null)}
                                />
                            ) : null}
                            {agent === 'cursor' ? (
                                <CursorImportActions
                                    selectedSession={selectedCursorImportSession}
                                    isLoading={cursorImport.isLoading}
                                    isDisabled={isFormDisabled}
                                    error={cursorImport.error}
                                    onChooseHistory={() => {
                                        setIsCursorImportDialogOpen(true)
                                        void cursorImport.refresh()
                                    }}
                                    onClear={() => setSelectedCursorImportSessionId(null)}
                                />
                            ) : null}
                        </AdvancedSettingsPopover>
                        <button
                            type="button"
                            data-testid="create"
                            onClick={start}
                            disabled={!canCreate && !canChooseToStart}
                            aria-busy={isSubmitting}
                            className="ml-auto inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-1.5 text-sm font-semibold text-white hover:bg-blue-500 transition-opacity hover:opacity-90 focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:pointer-events-none disabled:opacity-40"
                        >
                            {isSubmitting ? (
                                <>
                                    <Spinner size="sm" label={null} className="text-white" />
                                    <span>{t('newSession.creating')}</span>
                                </>
                            ) : (
                                <>
                                    <span>{createLabel ?? t('newSession.start')}</span>
                                    <ArrowUpIcon className="h-3.5 w-3.5 shrink-0" />
                                </>
                            )}
                        </button>
                    </div>
                </div>
            </div>

            <div className="mt-4 flex w-full flex-wrap items-center justify-center gap-2" data-testid="recent-projects-row">
                {recentProjects.length > 0 && (
                    <span className="text-xs text-[var(--app-hint)]">{t('newSession.recentProjects')}</span>
                )}
                {recentProjects.map((folder) => {
                    const name = getFriendlyFolderName(folder.path)
                    const { machineTitle } = folder
                    const sameNameHere = recentProjects.some((other) => other !== folder && other.machineId === folder.machineId
                        && getFriendlyFolderName(other.path) === name)
                    const qualifier = sameNameHere ? getParentDisplayPath(folder.path)
                        : folder.machineId !== machineId ? machineTitle : null
                    const isSelected = machineId === folder.machineId && machinePathKey(trimmedDirectory) === machinePathKey(folder.path)
                    const title = t('newSession.startInFolder', { path: folder.path, machine: machineTitle })
                    return (
                        <button
                            key={JSON.stringify([folder.machineId, folder.path])}
                            type="button"
                            onClick={() => selectProject(folder, true)}
                            disabled={isFormDisabled}
                            title={title}
                            aria-label={title}
                            className={`inline-flex min-h-8 max-w-[230px] items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors disabled:opacity-50 ${
                                isSelected
                                    ? 'border-blue-500/60 bg-blue-500/10 text-[var(--app-fg)]'
                                    : 'border-[var(--app-border)] bg-[var(--app-secondary-bg)] text-[var(--app-fg)] hover:border-[var(--app-link)]'
                            }`}
                        >
                            <FolderIcon className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                            <span className="truncate">{name}</span>
                            {qualifier && <span className="truncate text-[var(--app-hint)]">{qualifier}</span>}
                        </button>
                    )
                })}
                <button
                    type="button"
                    data-testid="direct-folder-picker-trigger"
                    onClick={() => setFolderPicker({ machineId: defaultPickerMachine, focusSearch: true, startOnConfirm: false })}
                    disabled={isFormDisabled || !defaultPickerMachine}
                    className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-dashed border-[var(--app-border)] px-2.5 text-xs text-[var(--app-hint)] transition-colors hover:border-[var(--app-link)] hover:text-[var(--app-link)] disabled:opacity-50"
                >
                    <FolderIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('newSession.chooseFolder')}</span>
                </button>
            </div>

            {!props.isLoading && !selectedMachine && (
                <p className="mt-3 text-sm text-[var(--app-hint)]">
                    {props.machines.length === 0 ? t('misc.noMachines') : requestedMachineId ? t('newSession.machineUnavailable') : null}
                </p>
            )}
            {(
                runnerSpawnError
                || directoryStatusMessage
                || agentAvailability.isLoading
                || agentAvailability.error
                || (machineId && availableAgents.length === 0)
                || error
                || spawnError
            ) ? (
                <div className="mt-3 flex w-full flex-col gap-2">
                    {runnerSpawnError ? (
                        <div className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-900/20 dark:text-red-400">
                            {t('newSession.runnerLastError', { error: runnerSpawnError })}
                        </div>
                    ) : null}

                    {directoryStatusMessage ? (
                        <div
                            className={`rounded-xl px-3 py-2 text-xs ${
                                directoryStatusTone === 'error'
                                    ? 'bg-red-50 text-red-600 dark:bg-red-900/20 dark:text-red-400'
                                    : 'bg-amber-500/10 text-[var(--app-fg)]'
                            }`}
                        >
                            {directoryStatusMessage}
                        </div>
                    ) : null}

                    {agentAvailability.isLoading ? (
                        <div className="rounded-xl bg-[var(--app-subtle-bg)] px-3 py-2 text-xs text-[var(--app-hint)]">
                            {t('newSession.agentAvailabilityLoading')}
                        </div>
                    ) : agentAvailability.error ? (
                        <div className="flex items-center justify-between gap-3 rounded-xl bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-900/20 dark:text-red-400">
                            <span>
                                {agentAvailability.upgradeRequired
                                    ? t('newSession.runnerUpgradeRequired')
                                    : t('newSession.agentAvailabilityFailed')}
                            </span>
                            <button type="button" className="underline" onClick={agentAvailability.refetch}>
                                {t('button.retry')}
                            </button>
                        </div>
                    ) : machineId && availableAgents.length === 0 ? (
                        <div className="rounded-xl bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-900/20 dark:text-red-400">
                            {t('newSession.noAvailableAgents')}
                        </div>
                    ) : null}

                    {(error ?? spawnError) ? (
                        <div className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-900/20 dark:text-red-400">
                            {error ?? spawnError}
                        </div>
                    ) : null}
                </div>
            ) : null}

            <FolderPickerModal
                isOpen={folderPicker !== null}
                api={props.api}
                machines={props.machines}
                machineId={pickerMachineId}
                selectedPath={pickerMachineId === machineId ? trimmedDirectory : ''}
                recentPaths={pickerRecentPaths}
                knownPaths={pickerKnownPaths}
                onMachineChange={(id) => setFolderPicker((picker) => picker && { ...picker, machineId: id })}
                onConfirm={handleFolderPickerConfirm}
                onClose={() => setFolderPicker(null)}
                autoFocusSearch={folderPicker?.focusSearch}
            />
            <CodexSessionSyncDialog
                isOpen={isCodexImportDialogOpen}
                onClose={() => setIsCodexImportDialogOpen(false)}
                sessions={codexImportSessions}
                currentCodexSessionId={selectedCodexImportSessionId}
                currentWorkDirectory={trimmedDirectory}
                selectionMode="multiple"
                onConfirm={async (sessionIds) => {
                    if (sessionIds.length === 1) {
                        const session = codexImportSessions.find((candidate) => candidate.id === sessionIds[0])
                        if (session) {
                            handleSelectCodexImportSession(session)
                            setIsCodexImportDialogOpen(false)
                        }
                        return
                    }
                    await handleBulkImportCodexSessions(sessionIds)
                }}
                onRestartCodexDesktop={handleRestartCodexDesktop}
                onArchiveSession={handleArchiveCodexImportSession}
                isPending={isBulkImportingCodexSessions}
                isRestartingCodexDesktop={isRestartingCodexDesktop}
                isLoading={isLoadingCodexImportSessions}
            />
            <PiSessionImportDialog
                isOpen={isPiImportDialogOpen}
                onClose={() => setIsPiImportDialogOpen(false)}
                sessions={piImport.sessions}
                currentSessionId={selectedPiImportSessionId}
                currentWorkDirectory={trimmedDirectory}
                onConfirm={async (sessionIds) => {
                    if (sessionIds.length === 1) {
                        const session = piImport.sessions.find((candidate) => candidate.id === sessionIds[0])
                        if (session) {
                            handleSelectPiImportSession(session)
                            setIsPiImportDialogOpen(false)
                        }
                        return
                    }
                    await handleBulkImportPiSessions(sessionIds)
                }}
                isPending={isBulkImportingPiSessions}
                isLoading={piImport.isLoading}
            />
            <OpencodeSessionImportDialog
                isOpen={isOpencodeImportDialogOpen}
                onClose={() => setIsOpencodeImportDialogOpen(false)}
                sessions={opencodeImport.sessions}
                currentSessionId={selectedOpencodeImportSessionId}
                currentWorkDirectory={trimmedDirectory}
                onConfirm={async (sessionIds) => {
                    if (sessionIds.length === 1) {
                        const session = opencodeImport.sessions.find((candidate) => candidate.id === sessionIds[0])
                        if (session) {
                            handleSelectOpencodeImportSession(session)
                            setIsOpencodeImportDialogOpen(false)
                        }
                        return
                    }
                    await handleBulkImportOpencodeSessions(sessionIds)
                }}
                isPending={isBulkImportingOpencodeSessions}
                isLoading={opencodeImport.isLoading}
            />
            <ClaudeSessionImportDialog
                isOpen={isClaudeImportDialogOpen}
                onClose={() => setIsClaudeImportDialogOpen(false)}
                sessions={claudeImport.sessions}
                currentSessionId={selectedClaudeImportSessionId}
                currentWorkDirectory={trimmedDirectory}
                onConfirm={async (sessionIds) => {
                    if (sessionIds.length === 1) {
                        const session = claudeImport.sessions.find((candidate) => candidate.id === sessionIds[0])
                        if (session) {
                            handleSelectClaudeImportSession(session)
                            setIsClaudeImportDialogOpen(false)
                        }
                        return
                    }
                    await handleBulkImportClaudeSessions(sessionIds)
                }}
                isPending={isBulkImportingClaudeSessions}
                isLoading={claudeImport.isLoading}
            />
            <CursorSessionImportDialog
                isOpen={isCursorImportDialogOpen}
                onClose={() => setIsCursorImportDialogOpen(false)}
                sessions={cursorImport.sessions}
                currentSessionId={selectedCursorImportSessionId}
                currentWorkDirectory={trimmedDirectory}
                onConfirm={async (sessionIds) => {
                    if (sessionIds.length === 1) {
                        const session = cursorImport.sessions.find((candidate) => candidate.id === sessionIds[0])
                        if (session) {
                            handleSelectCursorImportSession(session)
                            setIsCursorImportDialogOpen(false)
                        }
                        return
                    }
                    await handleBulkImportCursorSessions(sessionIds)
                }}
                isPending={isBulkImportingCursorSessions}
                isLoading={cursorImport.isLoading}
            />
            <ConfirmDialog
                isOpen={isDuplicateMergeConfirmOpen && duplicateSessionGroups.length > 0}
                onClose={closeDuplicateMergeDialog}
                title={t('codexSync.duplicates.confirm.title')}
                description={t('codexSync.duplicates.confirm.description')}
                confirmLabel={t('codexSync.duplicates.confirm.confirm')}
                confirmingLabel={t('codexSync.duplicates.confirm.confirming')}
                onConfirm={handleMergeDuplicateSessions}
                isPending={isMergingDuplicateSessions}
                centerTitle
            />
        </div>
    )
}
