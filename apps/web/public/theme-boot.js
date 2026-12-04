// Applies the saved theme and font before the app's stylesheet paints, so a
// reload does not flash the default theme. It is a file rather than an inline
// script because the hosted CSP allows no inline scripts (see public/_headers).
// The appearance carries the scheme each mode resolves to (ThemeProvider
// writes it), so this only has to pick light or dark. Each read stands alone,
// so one unreadable value cannot stop the others.
try {
  var font = localStorage.getItem('openmanager-font')
  if (font) document.documentElement.dataset.uiFont = font
} catch (error) {
  /* ignore */
}

// Schemes since gone, for a value saved before then (until ThemeProvider next
// saves): each paints the scheme that replaced it, as
// lib/theme-families.ts maps them. The Default family is gone: its `dark`,
// `light` and `black` paint Lovable's, and so does a first visit.
var replaced = {
  'neutral-light-soft': 'neutral-light',
  'lovable-light-inverse': 'lovable-light',
  black: 'lovable',
  dark: 'lovable',
  light: 'lovable-light',
}

var systemScheme = 'dark'
try {
  if (window.matchMedia('(prefers-color-scheme: light)').matches) systemScheme = 'light'
} catch (error) {
  /* ignore */
}

var theme = null
try {
  theme = localStorage.getItem('openmanager-theme')
} catch (error) {
  /* ignore */
}
try {
  var appearance = JSON.parse(localStorage.getItem('openmanager-appearance') || 'null')
  if (appearance && typeof appearance === 'object') {
    var scheme = appearance.mode === 'system' ? systemScheme : appearance.mode
    var resolved = appearance[scheme]
    if (typeof resolved === 'string') theme = resolved
  }
} catch (error) {
  /* unreadable: keep the single saved scheme */
}
if (!theme) theme = systemScheme
if (Object.prototype.hasOwnProperty.call(replaced, theme)) theme = replaced[theme]
if (/^[a-z-]+$/.test(theme)) document.documentElement.dataset.theme = theme
