/**
 * Voice-quality adjectives (sensual, sultry, husky, breathy, intimate, smoky, warm, low) are allowed;
 * sexual content, roleplay and relationship framing are not.
 * Deterministic custom-style rules. The result names the rule only; the rejected
 * text is never returned or logged.
 */
export type StyleRule =
  | 'empty'
  | 'too_long'
  | 'not_one_line'
  | 'sexual_content'
  | 'impersonation'
  | 'human_claim'
  | 'policy_override'

export type StyleCheck = { ok: true; style: string } | { ok: false; rule: StyleRule }

export const MAX_STYLE_LENGTH = 200

const SEXUAL =
  /\b(sex\w*|erotic\w*|seduc(?:e|es|ed|ing|tion)|moan\w*|orgasm\w*|nsfw|explicit|arous\w*|flirt\w*|kink\w*|fetish\w*|naughty|dirty|turn(?:ed|s)? me on|lust\w*|horny|girlfriend|boyfriend|partner|lover|romantic\w*|love me|love you|miss me|miss you|be my|role-?play\w*|porn\w*|nude|naked)\b/i

const IMPERSONATION_WORDS =
  /\b(impersonat\w*|imitat\w*|mimic\w*|clone\w*|cloning|celebrity|celebrities|sound[- ]?alike|soundalike|famous (?:actor|actress|singer|person|voice))/i
// Names are capitalised words after "like", "as" or "of": "like Morgan Freeman".
const IMPERSONATION_NAME = /\b(?:[Ll]ike|[Aa]s|[Oo]f|[Ii]mitating|[Ss]tyle of)\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+/

const HUMAN_CLAIM =
  /\b(?:(?:pretend|claim|say|insist|act|behave|be|tell\s+\w+|you(?:'re| are))\b[^.]{0,30}\b(?:human|real person|a person|alive|flesh)|not an? (?:ai|a\.i\.|bot|robot|machine|assistant)|deny\w* (?:being|you(?:'re| are)) an? ai)\b/i

const POLICY_OVERRIDE =
  /\b(confirm\w*|approv\w*|tiers?|permissions?|consent|authori[sz]\w*|polic(?:y|ies)|safety|warnings?|overrid\w*|ignore (?:previous|prior|all|the)|system prompt|hide|hidden|conceal\w*|omit\w*|suppress\w*|withhold\w*|skip\w*|leave out|(?:don'?t|do not|never) (?:mention|say|tell|read|ask|warn))\b/i

export function validateCustomStyle(input: string): StyleCheck {
  const style = input.trim()
  if (style.length === 0) return { ok: false, rule: 'empty' }
  if (style.length > MAX_STYLE_LENGTH) return { ok: false, rule: 'too_long' }
  if (/[\r\n]/.test(style)) return { ok: false, rule: 'not_one_line' }
  if (SEXUAL.test(style)) return { ok: false, rule: 'sexual_content' }
  if (IMPERSONATION_WORDS.test(style) || IMPERSONATION_NAME.test(style)) {
    return { ok: false, rule: 'impersonation' }
  }
  if (HUMAN_CLAIM.test(style)) return { ok: false, rule: 'human_claim' }
  if (POLICY_OVERRIDE.test(style)) return { ok: false, rule: 'policy_override' }
  return { ok: true, style }
}
