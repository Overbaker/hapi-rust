import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'

/**
 * On roomy screens the session terminal opens docked under the chat (chat on
 * top, terminal in the bottom third) instead of replacing it. Smaller screens
 * keep the full-pane terminal page.
 */
export const SESSION_TERMINAL_DOCK_QUERY = '(min-width: 1024px) and (min-height: 640px)'

const STORAGE_KEY = 'hapi-terminal-dock-fraction'
export const DEFAULT_TERMINAL_DOCK_FRACTION = 1 / 3
const MIN_FRACTION = 0.15
const MAX_FRACTION = 0.75

export function useSessionTerminalDockAvailable(): boolean {
    const [matches, setMatches] = useState(() => (
        typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia(SESSION_TERMINAL_DOCK_QUERY).matches
    ))

    useEffect(() => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
            return
        }
        const mql = window.matchMedia(SESSION_TERMINAL_DOCK_QUERY)
        const update = () => setMatches(mql.matches)
        update()
        mql.addEventListener('change', update)
        return () => mql.removeEventListener('change', update)
    }, [])

    return matches
}

function clampFraction(value: number): number {
    return Math.min(MAX_FRACTION, Math.max(MIN_FRACTION, value))
}

function loadFraction(): number {
    try {
        const stored = Number(localStorage.getItem(STORAGE_KEY))
        return Number.isFinite(stored) && stored > 0 ? clampFraction(stored) : DEFAULT_TERMINAL_DOCK_FRACTION
    } catch {
        return DEFAULT_TERMINAL_DOCK_FRACTION
    }
}

/**
 * Height of the docked terminal as a fraction of the session pane, adjusted by
 * dragging the divider above it (the divider's parent is the session pane).
 */
export function useTerminalDockResize() {
    const [fraction, setFraction] = useState(loadFraction)
    const [isDragging, setIsDragging] = useState(false)
    const containerRef = useRef<HTMLElement | null>(null)
    const pointerIdRef = useRef<number | null>(null)

    const onPointerDown = useCallback((event: React.PointerEvent<HTMLElement>) => {
        event.preventDefault()
        containerRef.current = event.currentTarget.parentElement
        pointerIdRef.current = event.pointerId
        setIsDragging(true)
    }, [])

    useEffect(() => {
        if (!isDragging) return
        const onMove = (event: PointerEvent) => {
            if (event.pointerId !== pointerIdRef.current) return
            const rect = containerRef.current?.getBoundingClientRect()
            if (!rect || rect.height <= 0) return
            setFraction(clampFraction((rect.bottom - event.clientY) / rect.height))
        }
        const onUp = (event: PointerEvent) => {
            if (event.pointerId !== pointerIdRef.current) return
            pointerIdRef.current = null
            setIsDragging(false)
        }
        const previousCursor = document.body.style.cursor
        const previousSelect = document.body.style.userSelect
        document.body.style.cursor = 'row-resize'
        document.body.style.userSelect = 'none'
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
        return () => {
            document.body.style.cursor = previousCursor
            document.body.style.userSelect = previousSelect
            window.removeEventListener('pointermove', onMove)
            window.removeEventListener('pointerup', onUp)
            window.removeEventListener('pointercancel', onUp)
        }
    }, [isDragging])

    useEffect(() => {
        if (isDragging) return
        try {
            localStorage.setItem(STORAGE_KEY, String(fraction))
        } catch {
            // Storage unavailable: the size just isn't remembered.
        }
    }, [fraction, isDragging])

    return { fraction, isDragging, onPointerDown }
}

type SessionTerminalDockState = {
    /** The terminal is rendered docked under the chat rather than as a full pane. */
    docked: boolean
    close: () => void
}

const SessionTerminalDockContext = createContext<SessionTerminalDockState | null>(null)

export const SessionTerminalDockProvider = SessionTerminalDockContext.Provider

export function useSessionTerminalDock(): SessionTerminalDockState | null {
    return useContext(SessionTerminalDockContext)
}

/** Seen by the chat: whether the terminal is currently docked under it. */
const SessionTerminalDockOpenContext = createContext(false)

export const SessionTerminalDockOpenProvider = SessionTerminalDockOpenContext.Provider

export function useSessionTerminalDockOpen(): boolean {
    return useContext(SessionTerminalDockOpenContext)
}
