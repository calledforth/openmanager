import type { ReactNode } from 'react'
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native'

import { usePhoneTheme } from '../theme/ThemeProvider'

export type SurfaceShadow = 'float' | 'rest' | 'none'

/**
 * The one recipe for everything that floats over content (the docks, the
 * header's buttons, sheets, popovers, the cards over the transcript): the
 * scheme's opaque floating surface, a hairline edge, and the float shadow.
 *
 * Solid on purpose. It used to be a live blur, which Android redraws on
 * every frame anything in the window animates: with a spinner or a shimmer
 * on screen, every surface re-blurred at the display's refresh rate and
 * drained the battery. A flat fill costs nothing to draw.
 */
export function Surface({
  shadow = 'rest',
  radius = 999,
  style,
  contentStyle,
  children,
}: {
  shadow?: SurfaceShadow
  radius?: number
  style?: StyleProp<ViewStyle>
  contentStyle?: StyleProp<ViewStyle>
  children?: ReactNode
}) {
  const theme = usePhoneTheme()
  return (
    <View
      style={[
        { borderRadius: radius, backgroundColor: theme.floatBg },
        shadow !== 'none'
          ? { boxShadow: shadow === 'float' ? theme.shadow.float : theme.shadow.rest }
          : null,
        style,
      ]}
    >
      <View style={[styles.clip, { borderRadius: radius }, contentStyle]}>{children}</View>
      {/* The edge over the fill, not on it: a border would add to a size measured without it. */}
      <View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          styles.edge,
          { borderRadius: radius, borderColor: theme.rule },
        ]}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  clip: { overflow: 'hidden' },
  edge: { borderWidth: StyleSheet.hairlineWidth },
})
