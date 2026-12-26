import type { ButtonHTMLAttributes } from 'react'

/** T3 Code's Button, as far as the story uses it. Its styles are in styles.ts. */
export function Button({
  variant = 'default',
  size = 'lg',
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  readonly variant?: 'default' | 'secondary' | 'ghost'
  readonly size?: 'lg' | 'touch'
}) {
  return <button type="button" className={`wr-btn ${variant} ${size} ${className}`} {...props} />
}

/**
 * "OM", drawn to stand where T3 Code has its "T3": the same height, weight and
 * baseline, with the round letter a little over both lines.
 */
export const MARK = {
  x: 0,
  y: 36.5,
  width: 124,
  height: 57,
  path: 'M29 36.5A28.5 28.5 0 1 0 29 93.5A28.5 28.5 0 1 0 29 36.5ZM29 47.8A17.2 17.2 0 1 1 29 82.2A17.2 17.2 0 1 1 29 47.8ZM67 93V37H78.6L95.5 65.4L112.4 37H124V93H111.6V59.2L98.4 81H92.4L79.4 59.6V93Z',
} as const
