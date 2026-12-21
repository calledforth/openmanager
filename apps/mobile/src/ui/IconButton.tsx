import type { ReactNode } from 'react'
import { View, type StyleProp, type ViewStyle } from 'react-native'

import { usePhoneTheme } from '../theme/ThemeProvider'
import { Surface } from './Surface'
import { tap } from './haptics'
import { Press } from './Press'

/**
 * A round button: a floating surface where it floats over content (back,
 * more, compose, jump to latest), or a flat fill where it sits in the
 * content itself (`surface="fill"`, a try-again on a page).
 */
export function IconButton({
  onPress,
  label,
  size = 36,
  surface = 'float',
  style,
  children,
}: {
  onPress?: () => void
  label: string
  size?: number
  surface?: 'float' | 'fill'
  style?: StyleProp<ViewStyle>
  children: ReactNode
}) {
  const theme = usePhoneTheme()
  const face = {
    width: size,
    height: size,
    alignItems: 'center',
    justifyContent: 'center',
  } as const
  return (
    <Press
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onPress={() => {
        tap()
        onPress?.()
      }}
      style={({ pressed }) => [surface === 'float' ? { opacity: pressed ? 0.7 : 1 } : null, style]}
    >
      {({ pressed }) =>
        surface === 'float' ? (
          <Surface radius={size / 2} contentStyle={face}>
            {children}
          </Surface>
        ) : (
          <View
            style={[
              face,
              { borderRadius: size / 2, backgroundColor: pressed ? theme.active : theme.hover },
            ]}
          >
            {children}
          </View>
        )
      }
    </Press>
  )
}
