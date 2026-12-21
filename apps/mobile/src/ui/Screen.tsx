import type { ReactNode } from 'react'
import { View, type StyleProp, type ViewStyle } from 'react-native'

import { usePhoneTheme } from '../theme/ThemeProvider'

/**
 * A page the size of the screen, on the canvas. Its content (the header's
 * words, the list) comes first; the header's buttons (`ScreenBar`), the dock,
 * the jump-to-latest button, its sheets and popovers float over it.
 */
export function Screen({ style, children }: { style?: StyleProp<ViewStyle>; children: ReactNode }) {
  const theme = usePhoneTheme()
  return <View style={[{ flex: 1, backgroundColor: theme.bg }, style]}>{children}</View>
}

/**
 * A header's floating buttons, over the header row the content leaves room
 * for (`top`, `height`). First in the screen, so a screen reader meets back
 * before the page; drawn above the content all the same.
 */
export function ScreenBar({
  top,
  height,
  inset = 20,
  left,
  right,
}: {
  top: number
  height: number
  /** From the screen's sides. */
  inset?: number
  left?: ReactNode
  right?: ReactNode
}) {
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: 'absolute',
        zIndex: 1,
        top,
        left: inset,
        right: inset,
        height,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
      }}
    >
      {/* The left cluster may run the row (a title beside Back); the right keeps its size. */}
      <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center' }}>
        {left}
      </View>
      <View>{right}</View>
    </View>
  )
}
