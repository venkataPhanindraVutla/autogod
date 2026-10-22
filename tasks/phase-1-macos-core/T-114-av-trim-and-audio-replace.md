# T-114 AV trim and audio replace

| Field | Value |
|---|---|
| Phase | Phase 1 follow-up (needed by UC-CMP-003 for gate 3) |
| Depends on | T-112, T-306 |
| Target path | `packages/tools/files-media/convert` (AV engine), `packages/evals/golden-tasks` |
| Size | S |

## Goal
`files.convert.av` can trim a clip and replace or mix its audio track, so the CMP-003 media package is expressible end to end.

## Requirements
1. Extend the typed ffmpeg argument schema (never free-form flags): `trim: { start_s, duration_s | end_s }`, `audio: { replace_with: path } | { mix_with: path, gain_db }`, `fade: { in_s?, out_s? }`. Paths under granted roots only.
2. Output to a new file by default; read back duration, resolution and audio stream count with `ffprobe` (injected executor) and compare to the plan; mismatch → E_PARTIAL.
3. Dry run returns the exact argv and the planned output properties.
4. Update the CMP-003 golden task: trim to 10 s, replace audio with the MP3, transcode to 1080x1920, thumbnail, upload as draft; alignment passes with no pending ids.

## Acceptance
- [ ] Trim and audio replace/mix produce the planned properties (tests with a fake executor and fixture ffprobe output).
- [ ] Out-of-root audio path is E_DENIED (test).
- [ ] CMP-003 golden task covers trim and soundtrack; alignment passes (test).
- [ ] Lint, typecheck, full suite pass.
