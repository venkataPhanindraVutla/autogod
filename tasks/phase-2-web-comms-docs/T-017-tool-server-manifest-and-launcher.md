# T-017 Tool server manifest and launcher

| Field | Value |
|---|---|
| Phase | Phase 2 |
| Depends on | T-002, T-003, T-009, T-012 (Done) |
| Target path | `packages/harness/src/launcher`, `config/tool-servers.json` (new) |
| Size | M |

## Why
Tool packages (native-os, files-media, dev-infra, browser, comms gateway, docs, gui-automation) export tools, but the daemon only starts the phase-0 stubs. Nothing makes the new tools reachable.

## Goal
`omnisd` starts every configured tool server as an MCP stdio child, indexes its capabilities in the retriever, and supervises it; the watchdog is launched with the same process group and lock paths.

## Requirements
1. A manifest (JSON, validated by Zod) lists each tool server: id, entry command, enabled flag, required environment (e.g. `OMNIS_MACOS_HELPER`), and granted roots.
2. Each tool package gets a thin MCP server entry (`src/server.ts`) built on the T-002 kit. The launcher spawns them in one process group.
3. On start, the launcher lists each server's capabilities, validates them against `capability-spec`, refuses duplicates across servers, and indexes them in the retriever.
4. Crash handling: restart with backoff, mark capabilities unavailable while down, never auto-restart more than N times per minute.
5. Per-user runtime directory (macOS: under `os.tmpdir()`, mode 0700, owner-checked) holds the input lock and heartbeat. The launcher must pass gui-automation `enforceOwnerOnlyDir: true` for its configured path (the owner-only check is otherwise skipped for caller-supplied paths); the same paths are passed to the watchdog's `--heartbeat` and `--lock` and to gui-automation.
6. The harness still never imports tools: the launcher works only from the manifest and MCP.

## Acceptance
- [ ] Daemon start brings up every enabled server and the retriever can find a capability from each.
- [ ] Duplicate capability id across two servers is refused at start with a clear error.
- [ ] A crashing server restarts with backoff and its capabilities report unavailable meanwhile.
- [ ] Watchdog and gui-automation receive the same per-user lock path.
