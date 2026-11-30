import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}))

import { EffortField } from './EffortField'

const baseProps = {
    effort: 'auto',
    onEffortChange: vi.fn(),
    reasoningEffort: 'default',
    onReasoningEffortChange: vi.fn(),
    isDisabled: false,
    piSelectedModel: null,
}

function choiceValues(container: HTMLElement) {
    return Array.from(container.querySelectorAll<HTMLInputElement | HTMLOptionElement>('input[type=radio], option'), choice => choice.value)
}

describe('EffortField', () => {
    it('uses a dropdown for a longer model-provided list', () => {
        const variants = ['minimal', 'low', 'medium', 'high', 'xhigh', 'deep', 'ultra']
        const onChange = vi.fn()
        const { container } = render(<EffortField {...baseProps} agent="opencode" opencodeVariantOptions={variants} onReasoningEffortChange={onChange} />)
        expect(choiceValues(container)).toEqual(['default', ...variants])
        fireEvent.change(screen.getByRole('combobox'), { target: { value: 'deep' } })
        expect(onChange).toHaveBeenCalledWith('deep')
    })

    it('renders Grok low/medium/high effort and forwards the selection', () => {
        const onChange = vi.fn()
        const { container } = render(
            <EffortField {...baseProps} agent="grok" onEffortChange={onChange} />
        )

        expect(choiceValues(container)).toEqual([
            'auto', 'low', 'medium', 'high'
        ])
        fireEvent.click(screen.getByRole('radio', { name: 'newSession.effort.low' }))
        expect(onChange).toHaveBeenCalledWith('low')
    })

    it('renders Grok model-dependent options when provided', () => {
        const { container } = render(
            <EffortField
                {...baseProps}
                agent="grok"
                grokOptions={[{ value: 'auto', label: 'Default' }, { value: 'high', label: 'High' }]}
            />
        )
        expect(choiceValues(container)).toEqual(['auto', 'high'])
    })

    it('renders Claude static effort levels', () => {
        const { container } = render(
            <EffortField {...baseProps} agent="claude" />
        )
        const values = choiceValues(container)
        expect(values[0]).toBe('auto')
        expect(values).toContain('low')
        expect(values).toContain('high')
    })

    it('renders the Claude levels the selected model accepts when provided', () => {
        const { container } = render(
            <EffortField
                {...baseProps}
                agent="claude"
                claudeOptions={[{ value: 'auto', label: 'Auto' }, { value: 'low', label: 'Low' }]}
            />
        )

        expect(choiceValues(container)).toEqual(['auto', 'low'])
    })

    it('renders Pi thinking levels and forwards the selection', () => {
        const onChange = vi.fn()
        const { container } = render(
            <EffortField {...baseProps} agent="pi" onEffortChange={onChange} />
        )
        const values = choiceValues(container)
        expect(values[0]).toBe('auto')
        expect(values).toEqual([
            'auto', 'off', 'minimal', 'low', 'medium', 'high'
        ])
        fireEvent.click(screen.getByRole('radio', { name: 'newSession.effort.high' }))
        expect(onChange).toHaveBeenCalledWith('high')
    })

    it('hides Pi effort when the selected model cannot reason', () => {
        const { container } = render(
            <EffortField {...baseProps} agent="pi" piSelectedModel={{ reasoning: false }} />
        )
        expect(container).toBeEmptyDOMElement()
    })

    it('filters Pi thinking levels by the selected model thinkingLevelMap', () => {
        const { container } = render(
            <EffortField
                {...baseProps}
                agent="pi"
                piSelectedModel={{
                    reasoning: true,
                    thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh', max: 'max' },
                }}
            />
        )
        expect(choiceValues(container)).toEqual([
            'auto', 'low', 'medium', 'high', 'xhigh', 'max'
        ])
    })

    it('renders Codex reasoning effort options', () => {
        const { container } = render(
            <EffortField {...baseProps} agent="codex" />
        )
        const values = choiceValues(container)
        expect(values).toContain('default')
        expect(values).toContain('high')
        // Codex static fallback excludes max (reserved for model-dependent lists).
        expect(values).not.toContain('max')
    })

    it('shows only the selected AGY family efforts and forwards a change', () => {
        const onChange = vi.fn()
        const { container } = render(<EffortField {...baseProps} agent="agy" effort="medium"
            agyOptions={[{ value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }]}
            onEffortChange={onChange} />)
        expect(choiceValues(container)).toEqual(['auto', 'medium', 'high'])
        fireEvent.click(screen.getByRole('radio', { name: 'newSession.effort.high' }))
        expect(onChange).toHaveBeenCalledWith('high')
    })

    it('hides AGY effort until the selected model has adjustable levels', () => {
        const { container } = render(
            <EffortField {...baseProps} agent="agy" />
        )
        expect(container).toBeEmptyDOMElement()
    })

    it('renders OpenCode dynamic variants with a default entry', () => {
        const { container } = render(
            <EffortField {...baseProps} agent="opencode" opencodeVariantOptions={['low', 'high', 'max']} />
        )
        expect(choiceValues(container)).toEqual([
            'default', 'low', 'high', 'max'
        ])
    })

    it('hides the OpenCode effort field when variants are an empty array', () => {
        const { container } = render(
            <EffortField {...baseProps} agent="opencode" opencodeVariantOptions={[]} />
        )
        expect(container).toBeEmptyDOMElement()
    })

    it('falls back to static OpenCode presets when variants are not provided', () => {
        const { container } = render(
            <EffortField {...baseProps} agent="opencode" opencodeVariantOptions={null} />
        )
        expect(choiceValues(container)).toEqual([
            'default', 'low', 'medium', 'high', 'max'
        ])
    })
})
