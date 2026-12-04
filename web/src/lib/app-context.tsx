import { createContext, useContext, type ReactNode } from 'react'
import type { ApiClient } from '@/api/client'

type AppContextValue = {
    api: ApiClient
    token: string
    baseUrl: string
    titleSuggestionAvailable?: boolean
}

const AppContext = createContext<AppContextValue | null>(null)

export function AppContextProvider(props: {
    value: AppContextValue
    children: ReactNode
}) {
    return (
        <AppContext.Provider value={props.value}>
            {props.children}
        </AppContext.Provider>
    )
}

export function useHubClock() {
    return useContext(AppContext)?.api.hubClock
}

/** Like useAppContext, but null outside the provider (components that only enhance with it). */
export function useOptionalAppContext(): AppContextValue | null {
    return useContext(AppContext)
}

export function useAppContext(): AppContextValue {
    const context = useContext(AppContext)
    if (!context) {
        throw new Error('AppContext is not available')
    }
    return context
}
