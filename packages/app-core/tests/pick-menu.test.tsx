// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { PickFooter, PickList } from '../src/components/ui/PickMenu'

let root: Root
let box: HTMLElement
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  box = document.body.appendChild(document.createElement('div'))
  root = createRoot(box)
})
afterEach(() => {
  act(() => root.unmount())
  box.remove()
})

it('Enter picks the row from the search, and leaves the footer’s button its own', () => {
  const onPick = vi.fn()
  act(() =>
    root.render(
      <PickList
        label="Labels"
        search="Label"
        items={[{ id: 'bug', label: 'bug' }]}
        onPick={onPick}
        footer={<PickFooter onClick={() => undefined}>Another filter</PickFooter>}
      />,
    ),
  )
  const enter = (target: Element) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    act(() => void target.dispatchEvent(event))
    return event
  }
  // Not prevented, so the browser clicks the button.
  expect(enter(box.querySelector('button')!).defaultPrevented).toBe(false)
  expect(onPick).not.toHaveBeenCalled()
  enter(box.querySelector('input')!)
  expect(onPick).toHaveBeenCalledWith('bug')
})
