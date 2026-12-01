import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { AdvancedSettingsPopover } from './AdvancedSettingsPopover'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}))

describe('AdvancedSettingsPopover', () => {
    it('keeps the icon-only trigger without a label', () => {
        render(<AdvancedSettingsPopover><div>body</div></AdvancedSettingsPopover>)
        const trigger = screen.getByTestId('advanced-settings-trigger')
        expect(trigger).toHaveAccessibleName('newSession.advancedSettings')
        expect(trigger).toHaveTextContent('')
        expect(trigger.className).toContain('rounded-lg')
    })

    it('renders a summary chip with the label, adjust name and indicator dot', () => {
        render(
            <AdvancedSettingsPopover triggerLabel="Medium · Default permissions" hasIndicator>
                <div data-testid="body">body</div>
            </AdvancedSettingsPopover>
        )
        const trigger = screen.getByTestId('advanced-settings-trigger')
        expect(trigger).toHaveAccessibleName('Medium · Default permissions – newSession.defaults.adjust')
        expect(trigger).toHaveTextContent('Medium · Default permissions')
        expect(trigger.getAttribute('aria-label')).toContain(trigger.textContent!)
        expect(trigger.className).toContain('rounded-full')
        expect(trigger.className).toContain('h-8')
        expect(screen.getByTestId('advanced-settings-indicator')).toBeInTheDocument()

        fireEvent.click(trigger)
        expect(screen.getByTestId('body')).toBeInTheDocument()
        expect(screen.getByRole('dialog', { name: 'newSession.advancedSettings' })).toBeInTheDocument()
    })

    it('omits the indicator when nothing differs from defaults', () => {
        render(<AdvancedSettingsPopover triggerLabel="x"><div /></AdvancedSettingsPopover>)
        expect(screen.queryByTestId('advanced-settings-indicator')).not.toBeInTheDocument()
    })

    it('does not open while disabled', () => {
        render(<AdvancedSettingsPopover triggerLabel="x" disabled><div data-testid="body" /></AdvancedSettingsPopover>)
        expect(screen.getByTestId('advanced-settings-trigger')).toBeDisabled()
        fireEvent.click(screen.getByTestId('advanced-settings-trigger'))
        expect(screen.queryByTestId('body')).not.toBeInTheDocument()
    })
})
