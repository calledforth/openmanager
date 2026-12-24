// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { PanelKeys, usePanelKeys } from '../src/components/side-panel/PanelKeys'
import { diffLines, diffStat } from '../src/components/scratchpad/line-diff'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('diffLines', () => {
  it('finds an append', () => {
    const lines = diffLines('a\nb', 'a\nb\nc')
    expect(lines.map((line) => line.kind)).toEqual(['same', 'same', 'added'])
    expect(diffStat(lines)).toEqual({ added: 1, removed: 0 })
  })

  it('pairs a changed line as a removal and an addition', () => {
    const lines = diffLines('- [ ] ship\nnotes', '- [x] ship\nnotes')
    expect(lines).toEqual([
      { kind: 'removed', text: '- [ ] ship' },
      { kind: 'added', text: '- [x] ship' },
      { kind: 'same', text: 'notes' },
    ])
  })

  it('treats an empty page as no lines', () => {
    expect(diffLines('', 'hello')).toEqual([{ kind: 'added', text: 'hello' }])
    expect(diffLines('hello', '')).toEqual([{ kind: 'removed', text: 'hello' }])
    expect(diffLines('', '')).toEqual([])
  })

  it('treats identical text as unchanged', () => {
    expect(diffStat(diffLines('x\ny', 'x\ny'))).toEqual({ added: 0, removed: 0 })
  })
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function press(key: string, target: EventTarget = document.body) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
}

let viewKeys: string[] = []

function View() {
  usePanelKeys((event) => {
    if (event.key === 'j') {
      viewKeys.push('j')
      return true
    }
    return false
  })
  return <div>view</div>
}

describe('PanelKeys', () => {
  beforeEach(() => {
    viewKeys = []
  })

  it("answers a lone view's keys while active", () => {
    act(() =>
      root.render(
        <PanelKeys active>
          <View />
        </PanelKeys>,
      ),
    )
    press('j')
    expect(viewKeys).toEqual(['j'])
  })

  it('leaves what is typed in a field to the field', () => {
    act(() =>
      root.render(
        <PanelKeys active>
          <View />
          <textarea />
        </PanelKeys>,
      ),
    )
    press('j', container.querySelector('textarea')!)
    expect(viewKeys).toEqual([])
  })

  it('stays quiet while inactive', () => {
    act(() =>
      root.render(
        <PanelKeys active={false}>
          <View />
        </PanelKeys>,
      ),
    )
    press('j')
    expect(viewKeys).toEqual([])
  })
})
