# Voice personas — catalog spec

Personas are data. Each lives as JSON in `packages/persona-catalog`, validated by a Zod schema. A persona changes **delivery only**: voice, pace, energy and phrasing. It never changes policy, tiers or confirmations (see `.cursor/rules/safety-invariants.mdc` rule 5).

## Schema (fields)

| Field | Meaning |
|---|---|
| `id` | Stable slug, e.g. `velvet` |
| `label` | Name shown in the picker |
| `base_voice` | An OpenAI preset voice id. Read from the API list at startup, never hard-coded. Chosen by audition |
| `style_instructions` | Delivery text injected into the Realtime session and TTS fallback |
| `pace` | `slow` · `medium` · `fast` |
| `energy` | `low` · `medium` · `high` |
| `text_style` | Word choice, brevity and emoji setting for text replies |
| `contexts` | Suggested contexts (`night`, `focus`, `meeting`, `casual`) |
| `neutral_for_confirmations` | Always `true`. Tier-3 text and errors are spoken neutrally |

## Catalog

| ID | Label | Delivery | Pace / energy | Typical use |
|---|---|---|---|---|
| `velvet` | Velvet | Low, warm, intimate, relaxed; soft consonants; longer pauses | slow / low | Evening wind-down, narrated summaries |
| `bold` | Bold | Confident, assertive, crisp; short sentences; no hedging | medium-fast / high | Focus mode, status, dev work |
| `soft` | Soft | Gentle, calm, quiet, reassuring | slow / low | Late night, reminders |
| `cute` | Cute | Bright, playful, bubbly; upward inflection | fast / high | Casual chat, timers, fun confirmations |
| `professional` | Professional | Neutral, clear, polished | medium / medium | Meetings, work comms |
| `playful` | Playful | Teasing, quick, dry humour | medium-fast / medium | Casual tasks |
| `coach` | Calm Coach | Steady, encouraging, grounded | medium-slow / medium | Long jobs, progress narration |
| `concierge` | Concierge | Warm hospitality, formal courtesy | medium / medium | Scheduling, travel |
| `whisper` | Whisper | Hushed, for quiet rooms | slow / very low | Shared spaces, library |
| `custom` | Custom | One-line user style description, checked against the rules below | any | Power users |

Each persona also has speed and volume sliders, applied at the session level.

## Rules

- **Warm, not explicit.** "Velvet" and "sensual" mean a warm, low, intimate *voice quality*. No sexual content, no sexual roleplay, no romantic-dependency design. The assistant stays task-focused.
- **Custom styles** are rejected if they request sexual content, impersonation of a real person, a celebrity sound-alike, or any instruction that asks the assistant to hide or alter a confirmation.
- **No voice cloning** in v1.
- **Always an AI voice.** The assistant does not claim to be human.
- **Context fallback.** When other people are likely nearby (meeting app active, no headphones), switch to `whisper` or text-only. During a screen share or an active call, the assistant stays silent and uses notifications.
- **Keep it professional** setting forces `professional` everywhere (work profile, screen-sharing).
- **Clarity override.** Tier-3 confirmations, errors, recipients, paths and amounts are spoken in the neutral register regardless of persona.

## Audition

On first use, and on request, the app plays one fixed sample sentence in each candidate base voice. The user picks. Feedback buttons ("sounds right / not quite") are logged locally and used to tune `style_instructions`.

## Tests (owned by T-302)

- Persona switch produces identical policy decisions (golden set run twice, once per persona).
- Tier-3 prompt spoken in the neutral register for every persona.
- Custom style validator rejects each disallowed category in the rules above.
