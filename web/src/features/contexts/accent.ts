import type { ContextInfo } from '@/gen/ketui/v1/services_pb'

/** The accent colours a Context can have. Their values are in `index.css` (`[data-accent='teal']`). */
export const ACCENTS = ['blue', 'teal', 'green', 'amber', 'orange', 'red', 'pink', 'purple'] as const
export type Accent = (typeof ACCENTS)[number]

/** A Context's accent; undefined when it has none, or one this version doesn't know (`config.yaml` is hand-editable). */
export function accentOf(c: Pick<ContextInfo, 'accent'> | undefined): Accent | undefined {
  return ACCENTS.find((a) => a === c?.accent)
}

/** The accent that several Contexts have in common, if any. */
export function commonAccent(contexts: readonly Pick<ContextInfo, 'accent'>[]): Accent | undefined {
  const first = accentOf(contexts[0])
  return contexts.every((c) => accentOf(c) === first) ? first : undefined
}

/** Props that colour a Context's name: its accent, else red when Protected, else `plain`. */
export function contextTone(c: { protected: boolean; accent?: string } | undefined, plain = ''): { className: string; 'data-accent'?: Accent } {
  const accent = accentOf({ accent: c?.accent ?? '' })
  if (accent) return { className: 'text-accent', 'data-accent': accent }
  return { className: c?.protected ? 'text-protected' : plain }
}
