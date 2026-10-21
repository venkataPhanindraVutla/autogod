# `packages/harness/src/taint`

**Responsibility:** Untrusted-content tracking that blocks tainted tier ≥2 arguments.

**Owning tasks:** T-010

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## Behaviour

`createTaintTracker()` keeps an in-memory set of tagged values. Sources are the four named in ARCHITECTURE §6: `web`, `email`, `document`, `tool_output`, plus `chat` (T-016). The executor reports `web` as `web_page`. User-authored input is not tagged.

| Call | What it does |
|---|---|
| `tag` | Records an untrusted blob. `label` is the origin shown on the confirm sheet (url or message id), not the body |
| `derive` | An excerpt stays tainted and keeps the parent's source and label |
| `read` | Returns the tagged text. Allowed |
| `summarize` | Records a caller-supplied summary as tainted output. Does not call a model |
| `assess` | One graph node. The effective tier comes from `evaluateGraph`, so escalation still only raises |

An argument is tainted when its provenance names a taint id, or when the argument string contains a tagged or derived value in full. A shorter slice of a page is not tainted unless `derive` recorded that slice. Confirmation is never parsed out of tainted text.

Effective tier ≥2 with any tainted argument returns `allowed: false` and `error.code` `E_DENIED` until `confirmation.taintIds` names every involved id. The decision's `sources` carry the origin. Tier 2 accepts `voice`, `click`, or `key`. Tier 3 rejects `voice` (`voiceCanApprove` is false) and accepts `click` or `key`. Tier 0 and tier 1, including read and summarize, are allowed with taint still attached. A confirmation covers that call only; it does not clear the taint.

`allowed: true` is the taint gate only. Untainted tier 3 is not blocked here. The policy pass still confirms it. This folder does not write logs, and error explanations do not include the tagged body.

## Safety checklist

- No mutating capability is declared here. There is no `dry_run`, idempotency key, or undo handle.
- The tagged body is not written to an error explanation, a source label, or a log line. `read` returns the text to the caller; the caller must not log it.
- A tainted value reaches a tier ≥2 argument only after confirmation that names the source. Without it, `assess` returns `E_DENIED`.
- No model call. Summaries are tagged by the caller, who must have used `ModelGateway`.
- This folder does not import `packages/tools`.

## Questions

Policy was not edited. The brief's target is this folder and it does not name a policy hook. `assess` calls `evaluateGraph` so the tier already includes T-005 escalation.

T-232's injection fixtures are not in the tree. The injection test uses four payloads (web, email, document, tool output) and blocks them with the same taint rule. There is no phrase denylist.

No `./taint` export was added to `packages/harness/package.json`. In-package tests import this folder directly.

## Fragment matching (T-016)

`createTaintTracker({ fragments: true })` is what the executor uses. A record then also keeps hashes of every 8-character window (`MIN_FRAGMENT`) of its normalized text and hashes of the entities in it. An argument is tainted when it shares a window or an entity. 8 is long enough that unrelated prose rarely collides and short enough that a pasted token or path fragment is caught; anything shorter that matters (recipient, host, path, glob token, amount) is an entity and has no length floor. `snapshot()` returns hashes and origin only and `restore()` rebuilds the gate from them, which is how the executor checkpoints taint without storing text. Without the option the T-010 rule above is unchanged.
