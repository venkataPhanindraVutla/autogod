export type SegmentKind =
  | 'confirmation_tier3'
  | 'error'
  | 'recipient'
  | 'path'
  | 'amount'
  | 'plain'

export interface UtteranceSegment {
  kind: SegmentKind
  text: string
}

export interface RenderedSegment {
  kind: SegmentKind
  text: string
  /** `neutral` for every non-plain segment, whatever the persona. */
  register: 'neutral' | 'persona'
}

export interface RenderedUtterance {
  segments: RenderedSegment[]
  /** True when any segment must be spoken in the neutral register. */
  has_neutral: boolean
}

/** Clarity override (safety rule 7). Persona is deliberately not a parameter. */
export function renderUtterance(segments: readonly UtteranceSegment[]): RenderedUtterance {
  const rendered = segments.map<RenderedSegment>((segment) => ({
    kind: segment.kind,
    text: segment.text,
    register: segment.kind === 'plain' ? 'persona' : 'neutral',
  }))
  return { segments: rendered, has_neutral: rendered.some((s) => s.register === 'neutral') }
}
