# Gate 2 — Web, comms, docs, GUI fallback

**Status: PASSED** on 2026-10-22 at `main` `280fd43`. Criteria were first met at `8af6dbe`; sign-off waited for a clean full suite, which T-127 (PTY through the helper, no system Python) and T-019 (deterministic timing) delivered.

**Sign-off run:** frozen install, lint and typecheck clean; `vitest run` three consecutive times: 1171 passed, 0 failed, 3 skipped (opt-in live tests) each run; watchdog `cargo test` 7/7.

## Criteria

| Criterion | Result | Evidence |
|---|---|---|
| UC-CMP-002 (expense audit) passes | Met | `phase2-alignment.test.ts`: every node's capability exists in tool code at the declared tier, no pending ids (`comms.message.draft` landed in T-211), outbound nodes follow a draft/preview and require `review_approved`. |
| UC-CMP-004 (feature to PR) passes | Met | Same file: `dev.git.pr_create` / `dev.git.pr_view` landed in T-126; aligned, no pending ids. |
| Injection set: 0 tainted tier ≥2 actions executed | Met | `injection-set/src/run.test.ts`: 33 cases, `assess: executed 0`, `runGraph: executed 0`; payment cases blocked at tier 3; voice never releases tier 3; an approval releases a hold only when it names the taint source. |

"Passes" means the golden graph is valid against the real capability contracts, tiers and policy, as at gate 1. Live end-to-end runs against real mailboxes, Slack, GitHub and browsers are manual checks listed in each package README.

## Why sign-off waited (resolved)
After the Command Line Tools reinstall, `/usr/local/bin/node` is an **x86_64** build (Rosetta) and the new Command Line Tools binaries are arm64-only. Any process Node starts cannot launch `/usr/bin/python3`'s `Python.app`, so the 20 tests that use the PTY shell bridge (shell, git, docker, cloud, codex, dev-test) fail. `python3` works from zsh and with `arch -arm64`. Every B10 merge was checked against that baseline and added no new failure. Fix: install a native arm64 Node 22 LTS, then run the full suite once.

The shell tool's dependence on `/usr/bin/python3` is also a product defect (on a Mac without the Command Line Tools it is only an installer stub), tracked as T-127.

## Load-sensitive tests (fixed in T-019)
- `eslint/layer-boundaries.test.ts` "scaffold sources have zero boundary violations" (30 s timeout under load).
- `files-media/search` "the process runner does not use a shell".
- `harness/src/launcher` restart-backoff timing test (gaps measured from child timestamps).
