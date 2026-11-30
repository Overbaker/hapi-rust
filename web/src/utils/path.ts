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

/** Resolve a pasted path using the runner's home and native Windows separators. */
export function resolveUserPathInput(raw: string, homeDir?: string | null): string {
    const input = sanitizeUserPathInput(raw)
    let path = input
    if (homeDir && /^~(?:[\\/]|$)/.test(input)) {
        path = joinMachinePath(homeDir, input.slice(2))
        if (input.length > 1 && /[\\/]$/.test(input) && !/[\\/]$/.test(path)) {
            path += isWindowsPath(homeDir) ? '\\' : '/'
        }
    }
    return isWindowsPath(path) ? path.replace(/\//g, '\\') : path
}

/** Compare paths on the runner, preserving case on POSIX and folding it on Windows. */
export function machinePathKey(path: string): string {
    const windows = isWindowsPath(path)
    const normalized = windows ? path.replace(/\\/g, '/').toLowerCase() : path
    const prefix = windows && normalized.startsWith('//') ? '//' : normalized.startsWith('/') ? '/' : ''
    const minimumDepth = prefix === '//' ? 2 : /^[a-z]:/.test(normalized) ? 1 : 0
    const parts: string[] = []
    for (const part of normalized.split('/')) {
        if (!part || part === '.') continue
        if (part !== '..') {
            parts.push(part)
        } else if (parts.length > minimumDepth && parts[parts.length - 1] !== '..') {
            parts.pop()
        } else if (!prefix && !minimumDepth) {
            parts.push(part)
        }
    }
    return prefix + parts.join('/')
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

function isSubsequence(query: string, text: string): boolean {
    let index = -1
    for (const char of query) {
        index = text.indexOf(char, index + 1)
        if (index === -1) return false
    }
    return true
}

/** Prefer exact and prefix matches, then substrings, then nonconsecutive letters. */
function pathMatchScore(query: string, name: string, fullPath: string): number | null {
    if (name === query || fullPath === query) return 0
    if (name.startsWith(query) || fullPath.startsWith(query)) return 1
    if (name.includes(query)) return 2
    if (fullPath.includes(query)) return 3

    if (isSubsequence(query, name)) return 4
    return isSubsequence(query, fullPath) ? 5 : null
}

export function rankPathSuggestions(query: string, candidates: readonly string[]): string[] {
    const needle = sanitizeUserPathInput(query).replace(/\\/g, '/').toLowerCase()
    const parentEnd = needle.lastIndexOf('/') + 1
    const parent = needle.slice(0, parentEnd)
    const absoluteParent = parent.startsWith('/') || /^[a-z]:\//.test(parent)
    const leaf = needle.slice(parentEnd)
    const ranked: Array<{ path: string; score: number }> = []
    const seen = new Set<string>()
    for (const path of candidates) {
        const key = machinePathKey(path)
        if (!key || seen.has(key)) continue
        seen.add(key)
        const full = path.replace(/\\/g, '/').toLowerCase()
        const name = getFriendlyFolderName(path).toLowerCase()
        let score: number | null
        if (absoluteParent) {
            if (!full.startsWith(parent)) continue
            const relative = full.slice(parent.length)
            score = pathMatchScore(leaf, name, relative)
        } else {
            score = pathMatchScore(needle, name, full)
        }
        if (score !== null) ranked.push({ path, score })
    }
    ranked.sort((a, b) => a.score - b.score)
    return ranked.map((item) => item.path)
}
