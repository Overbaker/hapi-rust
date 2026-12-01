import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiClient } from '@/api/client'
import type { MachinePathsExistsResponse } from '@/types/api'
import { useMachinePathsExists } from './useMachinePathsExists'

describe('useMachinePathsExists', () => {
    it.each([false, true])('returns a stale result without merging it after a machine switch (switch back: %s)', async (switchBack) => {
        const api = new ApiClient('')
        const oldResponse = Promise.withResolvers<MachinePathsExistsResponse>()
        const check = vi.spyOn(api, 'checkMachinePathsExists')
            .mockReturnValueOnce(oldResponse.promise)
            .mockResolvedValueOnce({ exists: { '/current': true } })
        const paths: string[] = []
        const { result, rerender } = renderHook(
            ({ machineId }) => useMachinePathsExists(api, machineId, paths),
            { initialProps: { machineId: 'a' } }
        )

        const pending = result.current.checkPathsExists(['/old'])
        rerender({ machineId: 'b' })
        if (switchBack) rerender({ machineId: 'a' })
        await act(async () => {
            await result.current.checkPathsExists(['/current'])
        })

        const staleResult = { exists: { '/old': false }, outsideWorkspaceRoots: ['/old'] }
        await act(async () => {
            oldResponse.resolve(staleResult)
            await expect(pending).resolves.toEqual(staleResult)
        })
        expect(check.mock.calls).toEqual([['a', ['/old']], [switchBack ? 'a' : 'b', ['/current']]])
        expect(result.current.pathExistence).toEqual({ '/current': true })
        expect(result.current.outsideWorkspaceRoots.size).toBe(0)
    })
})
