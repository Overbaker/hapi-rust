import type { SessionMetadataSummary } from '@/types/api'

export function resolveDisplayPath(path: string, metadata: SessionMetadataSummary | null): string {
    if (!metadata?.path) return path

    const root = metadata.path
    const lowerPath = path.toLowerCase()
    const lowerRoot = root.toLowerCase()
    if (!lowerPath.startsWith(lowerRoot)) return path

    const remainder = path.slice(root.length)
    if (remainder !== '' && !remainder.startsWith('/') && !remainder.startsWith('\\')) return path

    let out = remainder
    if (out.startsWith('/') || out.startsWith('\\')) {
        out = out.slice(1)
    }
    return out.length === 0 ? '<root>' : out
}

export function basename(path: string): string {
    const normalized = path.replace(/\\/g, '/')
    const parts = normalized.split('/').filter(Boolean)
    return parts.length > 0 ? parts[parts.length - 1] : path
}

/** Format a path like the compact project labels used by the session list. */
export function getPathDisplayName(path: string): string {
    if (path === 'Other') return path
    const parts = path.split(/[\\/]+/).filter(Boolean)
    if (parts.length === 0) return path
    if (parts.length === 1) return parts[0]
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
}

/**
 * Clean user-pasted path input (for example Windows Explorer "Copy as path"
 * which wraps paths in quotes, or a bare drive letter like `C:`).
 */
export function sanitizeUserPathInput(raw: string): string {
    let trimmed = raw.trim()
    if (
        trimmed.length >= 2
        && ((trimmed.startsWith('"') && trimmed.endsWith('"'))
            || (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ) {
        trimmed = trimmed.slice(1, -1).trim()
    }
    if (/^[A-Za-z]:$/.test(trimmed)) {
        return `${trimmed}\\`
    }
    return trimmed
}

/** Detect whether a path uses Windows drive or backslash syntax. */
export function isWindowsPath(path: string): boolean {
    return /^[A-Za-z]:([\\/]|$)/.test(path) || path.includes('\\')
}

/** Return just the clean folder name, drive root (`C:\`), or `/` without parent prefixes. */
export function getFriendlyFolderName(path: string): string {
    const trimmed = path.trim()
    if (!trimmed) return ''
    if (/^\/+$/.test(trimmed)) return '/'
    const driveRootMatch = /^([A-Za-z]:)[\\/]*$/.exec(trimmed)
    if (driveRootMatch) return `${driveRootMatch[1]}\\`
    const withoutTrailing = trimmed.replace(/[\\/]+$/, '')
    const parts = withoutTrailing.split(/[\\/]+/).filter(Boolean)
    if (parts.length === 0) return '/'
    return parts[parts.length - 1]!
}

/** Return the parent directory path, or `null` when already at a filesystem root. */
export function parentMachinePath(path: string): string | null {
    const trimmed = path.trim()
    if (!trimmed) return null
    if (/^\/+$/.test(trimmed)) return null
    if (/^[A-Za-z]:[\\/]*$/.test(trimmed)) return null

    if (isWindowsPath(trimmed)) {
        if (trimmed.startsWith('\\\\')) {
            const parts = trimmed.slice(2).replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean)
            if (parts.length <= 2) return null
            return `\\\\${parts.slice(0, -1).join('\\')}`
        }
        if (/^[A-Za-z]:/.test(trimmed)) {
            const drive = trimmed.slice(0, 2)
            const segments = trimmed.slice(2).replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean)
            if (segments.length === 0) return null
            if (segments.length === 1) return `${drive}\\`
            return `${drive}\\${segments.slice(0, -1).join('\\')}`
        }
        const segments = trimmed.replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean)
        if (segments.length <= 1) return null
        return segments.slice(0, -1).join('\\')
    }

    const isAbsolute = trimmed.startsWith('/')
    const segments = trimmed.replace(/\/+$/, '').split('/').filter(Boolean)
    if (isAbsolute) {
        if (segments.length === 0) return null
        if (segments.length === 1) return '/'
        return `/${segments.slice(0, -1).join('/')}`
    }
    if (segments.length <= 1) return null
    return segments.slice(0, -1).join('/')
}

/** Return the parent directory cleanly formatted for display, or `''` at root. */
export function getParentDisplayPath(path: string): string {
    return parentMachinePath(path) ?? ''
}

/** Join a base directory and child segment using the appropriate separator for the machine. */
export function joinMachinePath(base: string, child: string, platform?: string): string {
    const cleanBase = base.trim()
    const useBackslash = platform === 'win32' || isWindowsPath(cleanBase)
    const sep = useBackslash ? '\\' : '/'
    const cleanChild = child.trim().replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep)
    if (!cleanBase) return cleanChild
    if (!cleanChild) return cleanBase

    if (useBackslash) {
        const driveRootMatch = /^([A-Za-z]:)[\\/]*$/.exec(cleanBase)
        if (driveRootMatch) {
            return `${driveRootMatch[1]}\\${cleanChild}`
        }
        if (cleanBase.startsWith('\\\\')) {
            const rest = cleanBase.slice(2).replace(/[\\/]+/g, '\\').replace(/\\+$/, '')
            return `\\\\${rest}\\${cleanChild}`
        }
        const normalizedBase = cleanBase.replace(/[\\/]+/g, '\\').replace(/\\+$/, '')
        return `${normalizedBase}\\${cleanChild}`
    }

    if (/^\/+$/.test(cleanBase)) {
        return `/${cleanChild}`
    }
    const normalizedBase = cleanBase.replace(/[\\/]+/g, '/').replace(/\/+$/, '')
    return `${normalizedBase}/${cleanChild}`
}

/** Parse a POSIX or Windows path into clickable breadcrumb segments. */
export function parsePathBreadcrumbs(path: string): Array<{ label: string; path: string }> {
    const trimmed = path.trim()
    if (!trimmed) return []

    if (/^[A-Za-z]:/.test(trimmed)) {
        const drive = trimmed.slice(0, 2)
        const driveRoot = `${drive}\\`
        const crumbs: Array<{ label: string; path: string }> = [{ label: drive, path: driveRoot }]
        const segments = trimmed.slice(2).split(/[\\/]+/).filter(Boolean)
        let acc = driveRoot
        for (const segment of segments) {
            acc = acc.endsWith('\\') ? `${acc}${segment}` : `${acc}\\${segment}`
            crumbs.push({ label: segment, path: acc })
        }
        return crumbs
    }

    if (trimmed.startsWith('\\\\')) {
        const parts = trimmed.slice(2).split(/[\\/]+/).filter(Boolean)
        if (parts.length < 2) {
            return [{ label: trimmed, path: trimmed }]
        }
        let acc = `\\\\${parts[0]}\\${parts[1]}`
        const crumbs: Array<{ label: string; path: string }> = [{ label: acc, path: acc }]
        for (const segment of parts.slice(2)) {
            acc = `${acc}\\${segment}`
            crumbs.push({ label: segment, path: acc })
        }
        return crumbs
    }

    if (trimmed.startsWith('/')) {
        const crumbs: Array<{ label: string; path: string }> = [{ label: '/', path: '/' }]
        const segments = trimmed.split('/').filter(Boolean)
        let acc = ''
        for (const segment of segments) {
            acc = `${acc}/${segment}`
            crumbs.push({ label: segment, path: acc })
        }
        return crumbs
    }

    const sep = isWindowsPath(trimmed) ? '\\' : '/'
    const segments = trimmed.split(/[\\/]+/).filter(Boolean)
    const crumbs: Array<{ label: string; path: string }> = []
    let acc = ''
    for (const segment of segments) {
        acc = acc ? `${acc}${sep}${segment}` : segment
        crumbs.push({ label: segment, path: acc })
    }
    return crumbs
}

/**
 * Split a typed path into its parent directory and trailing prefix for live
 * filesystem autocompletion. Returns `null` for plain keywords with no separator.
 */
export function splitPathForCompletion(input: string): { parentDir: string; prefix: string } | null {
    const sanitized = sanitizeUserPathInput(input)
    if (!sanitized) return null
    if (!sanitized.includes('/') && !sanitized.includes('\\')) {
        return null
    }

    if (isWindowsPath(sanitized)) {
        const driveOnly = /^([A-Za-z]:)[\\/]+$/.exec(sanitized)
        if (driveOnly) {
            return { parentDir: `${driveOnly[1]}\\`, prefix: '' }
        }
        const win = sanitized.replace(/\//g, '\\')
        if (win.startsWith('\\\\')) {
            const lastSep = win.lastIndexOf('\\')
            if (lastSep <= 1) return null
            const rawParent = win.slice(0, lastSep).replace(/\\+$/, '')
            const prefix = win.slice(lastSep + 1)
            const parts = rawParent.slice(2).split('\\').filter(Boolean)
            if (parts.length < 2) {
                return null
            }
            return { parentDir: `\\\\${parts.join('\\')}`, prefix }
        }
        const lastSep = win.lastIndexOf('\\')
        const prefix = win.slice(lastSep + 1)
        const rawParent = win.slice(0, lastSep)
        const driveParent = /^([A-Za-z]:)\\*$/.exec(rawParent)
        const parentDir = driveParent
            ? `${driveParent[1]}\\`
            : rawParent.replace(/\\+$/, '')
        if (!parentDir) return null
        return { parentDir, prefix }
    }

    const lastSep = sanitized.lastIndexOf('/')
    const prefix = sanitized.slice(lastSep + 1)
    const rawParent = sanitized.slice(0, lastSep).replace(/\/+$/, '')
    const parentDir = rawParent === '' ? '/' : rawParent
    return { parentDir, prefix }
}

/**
 * Rank candidate paths against a query:
 * exact folder-name match > folder-name prefix > folder-name substring > full-path substring.
 * Case-insensitive, treating `/` and `\` equivalently.
 */
export function rankPathSuggestions(query: string, candidates: readonly string[]): string[] {
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const candidate of candidates) {
        if (!candidate || seen.has(candidate)) continue
        seen.add(candidate)
        deduped.push(candidate)
    }

    const normalizedQuery = sanitizeUserPathInput(query).replace(/\\/g, '/').toLowerCase()
    if (!normalizedQuery) return deduped

    const ranked: Array<{ path: string; tier: number; index: number }> = []
    for (let index = 0; index < deduped.length; index += 1) {
        const candidate = deduped[index]!
        const folder = getFriendlyFolderName(candidate).replace(/\\/g, '/').toLowerCase()
        const full = candidate.replace(/\\/g, '/').toLowerCase()

        let tier: number | null = null
        if (folder === normalizedQuery) {
            tier = 0
        } else if (folder.startsWith(normalizedQuery)) {
            tier = 1
        } else if (folder.includes(normalizedQuery)) {
            tier = 2
        } else if (full.includes(normalizedQuery)) {
            tier = 3
        }

        if (tier !== null) {
            ranked.push({ path: candidate, tier, index })
        }
    }

    ranked.sort((a, b) => (a.tier - b.tier) || (a.index - b.index))
    return ranked.map((item) => item.path)
}
