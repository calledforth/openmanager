import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { useTheme } from './theme-provider'
import { renderWithTheme } from '../test-utils'

afterEach(() => {
  cleanup()
  localStorage.clear()
  delete document.documentElement.dataset.theme
  delete document.documentElement.dataset.uiFont
})

function ThemeProbe() {
  const { theme, setTheme } = useTheme()
  return (
    <div>
      <span data-testid="theme-value">{theme}</span>
      <button type="button" onClick={() => setTheme('carbon-light')}>
        Carbon light
      </button>
      <button type="button" onClick={() => setTheme('lovable')}>
        Lovable
      </button>
    </div>
  )
}

describe('ThemeProvider', () => {
  it('defaults to Lovable and applies other schemes', async () => {
    const user = userEvent.setup()
    renderWithTheme(<ThemeProbe />)

    expect(screen.getByTestId('theme-value').textContent).toBe('lovable')
    expect(document.documentElement.dataset.theme).toBe('lovable')

    await user.click(screen.getByRole('button', { name: 'Carbon light' }))
    expect(document.documentElement.dataset.theme).toBe('carbon-light')
    expect(localStorage.getItem('openmanager-theme')).toBe('carbon-light')

    await user.click(screen.getByRole('button', { name: 'Lovable' }))
    expect(document.documentElement.dataset.theme).toBe('lovable')
  })
})
