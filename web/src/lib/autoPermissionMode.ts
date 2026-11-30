import { getPermissionModesForFlavor, type PermissionMode } from '@hapi/protocol'

/** Modes labelled "Auto" in the UI, in preference order (Claude/Grok `auto`, Codex `autoReview`). */
const AUTO_PERMISSION_MODES: readonly PermissionMode[] = ['auto', 'autoReview']

/**
 * The flavor's "Auto" permission mode — the product default for new sessions —
 * or null when the flavor has none (e.g. Pi, DSH), in which case callers keep
 * the flavor's own default.
 */
export function getAutoPermissionModeForFlavor(flavor: string | null | undefined): PermissionMode | null {
    const modes = getPermissionModesForFlavor(flavor)
    return AUTO_PERMISSION_MODES.find((mode) => modes.includes(mode)) ?? null
}
