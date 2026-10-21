# T-126 GitHub pull requests

| Field | Value |
|---|---|
| Phase | Phase 1 follow-up (needed by UC-CMP-004 for gate 2) |
| Depends on | T-120, T-122 (Done) |
| Target path | `packages/tools/dev-infra/git` |
| Size | S |

## Goal
`dev.git.pr_create` (tier 2, rung T1) and `dev.git.pr_view` (tier 0) through the `gh` CLI via the T-120 executor, with the same identity, hook and pager rules as T-122.

## Requirements
- `pr_create` requires title, base, head; body optional. Dry run returns the exact `gh pr create` invocation and the diff summary (files, insertions, deletions) without creating anything.
- Draft by default; a non-draft PR is the same tier but the preview says so.
- Never `--fill` from untrusted content without the taint gate (titles/bodies built from issue or web text are tainted).
- Repository host must be the repo's configured remote; a different host is E_DENIED.
- Auth via `gh`'s own credential store; tokens never pass through arguments or logs.
- Update the UC-CMP-004 golden task: move `dev.git.pr_create` out of `pending_capabilities`.

## Acceptance
- [ ] Dry run creates nothing and shows the full plan.
- [ ] Missing `gh` or unauthenticated `gh` returns E_UNSUPPORTED / E_DENIED with an explanation.
- [ ] CMP-004 golden alignment passes with no pending ids.
