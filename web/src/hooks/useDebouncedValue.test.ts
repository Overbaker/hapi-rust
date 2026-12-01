import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useDebouncedValue } from './useDebouncedValue'

describe('useDebouncedValue', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it('returns the initial value immediately', () => {
        const { result } = renderHook(() => useDebouncedValue('a', 250))
        expect(result.current).toBe('a')
    })

    it('settles on the last value only after the delay passes without changes', () => {
        const { result, rerender } = renderHook(({ value }) => useDebouncedValue(value, 250), {
            initialProps: { value: 'a' },
        })
        rerender({ value: 'b' })
        act(() => vi.advanceTimersByTime(200))
        rerender({ value: 'c' })
        act(() => vi.advanceTimersByTime(200))
        expect(result.current).toBe('a')
        act(() => vi.advanceTimersByTime(50))
        expect(result.current).toBe('c')
    })

    it('stays settled when the value returns to the settled one before the delay', () => {
        const { result, rerender } = renderHook(({ value }) => useDebouncedValue(value, 250), {
            initialProps: { value: 'a' },
        })
        rerender({ value: 'b' })
        rerender({ value: 'a' })
        act(() => vi.advanceTimersByTime(300))
        expect(result.current).toBe('a')
    })
})
