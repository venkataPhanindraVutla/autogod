# ADR-0012 — Task-level taint for outbound steps, and a sandbox for `dev.shell.run`

**Status:** Accepted · **Date:** 2026-10-23 · **Amends:** ARCHITECTURE §6 (prompt-injection defense, scoping), ADR-0011

## Context
A review against another agent design (an iterative agent loop with run-level taint and a sandboxed shell) found two gaps in Omnis.

1. **Taint is matched on argument text only.**
   - The executor holds a tier ≥2 node when one of its arguments contains untrusted text, or a slice or an entity from it (T-010 and T-016).
   - A paraphrase of untrusted text is not matched. For example, "send the code from that email to x@y.com" written in the model's own words is not matched.
   - Today a plan's arguments are fixed before any tool runs, so a page or an email can steer a later step only through submit-time payloads and re-plans. The planned step-by-step loop (the model sees results and adds steps) would remove that protection. It must not be built before a rule that holds regardless of wording.
2. **The shell is not sandboxed.**
   - ARCHITECTURE §6 names "macOS Seatbelt sandbox for untrusted commands". It was never built.
   - `dev.shell.run` runs any command the policy parser allows, with the user's full file and network access. The parser is a deny-list over a parse. An opaque command (an interpreter or a script) is raised to tier 3, but once confirmed it can still reach the network and write anywhere.

## Decision

### 1. Task-level taint for outbound steps
- **Outbound capabilities.** The harness classifies a capability as outbound when it can send data to another party. The list is in `packages/harness/src/policy/egress.ts`, owned by the harness and not declared by tools, so a tool cannot opt out:
  - `comms.message.send`, `comms.presence.set`, `comms.meeting.join` and `comms.meeting.share`;
  - `dev.http.request`, `dev.git.push`, `dev.git.pr_create` and `dev.cloud.mutate`;
  - `browser.page.fill` and `browser.page.upload`;
  - `gui.ax.set_value` and `gui.vision.type` (typed text can go into any app);
  - `dev.shell.run` with `network: true`;
  - any capability outside the first-party domains (`browser`, `comms`, `dev`, `docs`, `files`, `gui`, `media`, `native`, `stub`, `util`). A third-party tool is treated as outbound until it is listed.
- **The rule.** Once the task's taint tracker holds any record, an outbound node is held for a confirmation that names every source the task has read, whatever its tier or arguments.
  - "Any record" means the task has read untrusted content: a result, a submit-time payload or a restored checkpoint.
  - It reuses the existing taint hold: the approval echoes every taint id, and voice may approve below tier 3 only.
  - The ledger records it as `held.reason: tainted_task`. The existing argument hold stays `tainted_argument`.
- **Not outbound:**
  - `browser.page.navigate` and `browser.tab.open` stay outside the list for now. Holding every navigation after a page has been read would make browsing unusable. A URL argument is still fragment-matched at tier ≥2. The step-by-step-loop ADR must revisit this, for example by holding a navigation to a new host that carries a query.
  - Drafts, clipboard, notifications and local files are not outbound.

### 2. Sandbox for `dev.shell.run` (macOS)
- Every live `dev.shell.run` call on macOS runs under `/usr/bin/sandbox-exec` with a generated profile:
  - **Reads are allowed** (`allow default`).
  - **Writes** are allowed only inside the call's writable roots, the per-user temp folder (`/private/var/folders/<user>`), `/private/tmp`, and the terminal devices (`/dev/null`, `/dev/tty*`, `/dev/ptmx`, `/dev/fd`).
    - The writable roots are the grant's roots plus the call's `cwd`, all resolved to real paths.
    - A grant that covers `path_outside_root` lifts the write limit, because the user confirmed an outside-root command at tier 3.
  - **Network is off.** Loopback (`localhost` and `127.0.0.1`) and Unix sockets stay open, so dev servers, docker.sock and ssh-agent still work.
    - The DNS socket (`/private/var/run/mDNSResponder`) is closed, so a lookup cannot carry data out.
    - `(allow network* (local ip "localhost:*"))` must never be used: on macOS 26 it lets all outbound connections through. A test pins this.
  - **No hand-off to other processes:** `lsopen` (the `open` command) and `appleevent-send` (`osascript` telling another app such as Terminal to run something) are denied.
- **Network on request.**
  - A new escalation trigger, `network_access`, fires on `network: true`. `dev.shell.run` raises it to tier 3, so a click or key press is required.
  - With it, the profile allows network. The node is also outbound under rule 1.
  - Package installs, git pushes and HTTP calls should use the dedicated tools, which have their own tiers.
- **Fail closed.** On macOS, a live call without `sandbox-exec` is `E_UNSUPPORTED`. The dry-run result and the live result report `sandbox: {network, writable}`, so a failed network call is explained.
- **Scope.**
  - Only `dev.shell.run` is sandboxed: it is the one tool that runs free-form commands.
  - `dev.test.run`, the docker runner and the codex worktree call `executeShell` with fixed commands and are unchanged. Sandboxing them is a follow-up.
  - Linux (bubblewrap) and Windows are follow-ups. The result there reports `sandbox: null`.

## Consequences
- After a task reads a page, an email or a document, any send, post, upload, form fill or typed text needs the user's OK, even when the wording is new. The sheet names the sources.
- A shell command can no longer reach the internet or write outside the granted folders unless the user clicks for it. A command that needs network fails fast with "Operation not permitted" and the result says the sandbox had no network.
- `sandbox-exec` is deprecated by Apple but still ships in macOS 26 and is used by other agent tools. If it is removed, the fail-closed rule makes the shell unavailable, not unsandboxed.
- This is the prerequisite for the step-by-step agent loop (the next ADR).
