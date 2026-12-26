import { Fragment, type ReactNode } from 'react'

/**
 * T3 Code's copy goes through gt-react to be translated. This keeps its slides
 * as they are and says everything in English.
 */

export const LOCALE = 'en-US'
export const useLocale = () => LOCALE

type Children = { readonly children: ReactNode }

export const T = ({ children }: Children) => <Fragment>{children}</Fragment>
export const Var = T

export const Num = ({
  children,
  options,
}: {
  readonly children: number
  readonly options?: Intl.NumberFormatOptions
}) => <Fragment>{children.toLocaleString(LOCALE, options)}</Fragment>

export const Plural = ({
  n,
  one,
  children,
}: Children & { readonly n: number; readonly one: ReactNode }) => (
  <Fragment>{n === 1 ? one : children}</Fragment>
)

/** A value in a sentence: text, or `{ name: text }` as gt-react names it for translators. */
type Piece = string | number | Readonly<Record<string, string | number>>

const say = (piece: Piece) => String(typeof piece === 'object' ? Object.values(piece)[0] : piece)

export const part = (words: TemplateStringsArray, ...pieces: Piece[]) =>
  words.reduce((said, word, index) => said + say(pieces[index - 1]!) + word)

export const plural = (
  { count }: { readonly count: number },
  { one, other }: { readonly one: string; readonly other: string },
) => (count === 1 ? one : other)

type Say = (words: TemplateStringsArray, ...pieces: Piece[]) => string
type GT = Say & ((options: { readonly context: string }) => Say)

const gt = ((first: TemplateStringsArray | { readonly context: string }, ...pieces: Piece[]) =>
  'context' in first ? part : part(first, ...pieces)) as GT

export const useGT = () => gt
