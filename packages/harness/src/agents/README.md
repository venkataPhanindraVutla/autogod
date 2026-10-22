# `packages/harness/src/agents`

**Responsibility:** Manager and specialist agents with handoffs.

Six specialists: System, Files, Dev (T-131), Browser, Comms, Docs (T-231). `gui.*` is not a specialist domain (computer-use loop, rung T5). Media stays a separate specialist, so Files does not own `media.*`.

**Owning tasks:** T-131, T-231

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. This folder may import other harness modules. It does not import `packages/tools`. A specialist sees tools only from its `ToolRetriever` or from an injected list of that same shape.

## Behaviour

`createSpecialist` binds one id. The domain list is fixed: `system` → `native.*`, `files` → `files.*`, `dev` → `dev.*`. A caller cannot pass a wider list. `catalogForSpecialist` keeps only that specialist's entries so the retriever can be indexed per specialist. `load` and `search` still reject a capability from another domain with `E_UNSUPPORTED` instead of dropping it.

Core tools (`ask_user`, `observe`, `finish`) and `search_tools` stay on the view. They are the retriever's always-on tools, not another specialist's capabilities. Catalog descriptions are not copied onto the view.

`plan` calls `planGraph` with alias `reason` and only the capabilities just retrieved. It does not forward descriptions. Agents take no persona: their schemas are strict, so a persona field is rejected (persona affects voice delivery only, see `packages/persona-catalog`). `review` runs `evaluateGraph` on the whole node list, then the taint tracker when one was passed. A voice approval is rejected when any confirmation is tier 3.

`createManager` calls `classifyIntent` (alias `fast`).

- `single_step` bypasses the manager: no handoff, no specialist retrieve.
- `ambiguous` returns the router's one question and does not hand off.
- `unsafe` stays flagged and does not hand off. T-008 left continuation unspecified; handing off would start domain work before policy.
- `multi_step` asks alias `fast` for an ordered list of these three specialists. Each handoff is appended to the trace before that specialist's tools are loaded. The manager does not receive a capability catalog.

`focus` is the agents-as-tools call. It records `trace.focused` and leaves `trace.handoffs` empty.

A retrieval failure after the handoff list is chosen still returns those handoffs on `AgentError.trace`. The error text does not reuse the retriever's message.

## Acceptance

| Checkbox | Test |
|---|---|
| Each specialist sees only its own tools | `Each specialist sees only its own tools` |
| every handoff appears in the trace | `every handoff appears in the trace` |

Failure paths: each specialist rejects a foreign tool (`system rejects a foreign tool`, `files rejects a foreign tool`, `dev rejects a foreign tool`); `search_tools result outside the specialist is E_UNSUPPORTED`; `a specialist with no tool source is E_UNSUPPORTED`; `an unscoped retriever result is E_UNSUPPORTED`; `a handoff target outside system, files, and dev is E_UNSUPPORTED`; `an aborted route is E_TIMEOUT`; `an empty intent is E_UNSUPPORTED`; `tainted tier 2 arguments are denied`; `a model tier does not lower the capability`; `a plan that names another specialist's tool is E_UNSUPPORTED`.

The brief names no new capability. Nothing in this folder declares one.

## Safety

- No mutating capability is declared here. Surfaced capabilities keep their tier, `dry_run`, idempotency key, and `tier_escalation`. `no argument lowers a tier` rejects a top-level `tier` and shows an escalation only raises.
- Logs record specialist ids, capability ids, and error codes. Queries, descriptions, arguments, and file bodies are not logged. `no secret or file body in logs, errors, or results`.
- Tainted tool text in a tier ≥2 argument is denied unless the taint confirmation names the source. Voice cannot satisfy a tier 3 taint confirmation.
- Model calls go through `ModelGateway`: `fast` for routing and handoff selection, `reason` inside `planGraph`, `embed` inside the retriever. No other alias is used.
- `tier 3 is not approvable by voice` (click and key still return the policy pass; tier 2 voice is unchanged).
- This folder does not import `packages/tools`.

## Questions

- Unsafe routes are flagged and not handed off, because T-008 did not say planning continues.
- Domain ownership is the capability id's first segment (`native`, `files`, `dev`). `media`, `browser`, `comms`, `docs`, and `calendar` are not owned here.
- The integrator should add this export. It is not in `package.json` yet:

```json
"./agents": "./src/agents/index.ts"
```

## T-231 additions

`browser` → `browser.*`, `comms` → `comms.*`, `docs` → `docs.*`. `manager.handoffData({from,to,outputs}, tracker)` tags outputs as untrusted (default source web/email/document) and returns taint ids only, never text; the receiver's `review`/`plan` with the same tracker gates tier >= 2 arguments. Comms carries prompt hints on `view.instructions` (`SPECIALIST_INSTRUCTIONS`); policy and taint never read them. Tests: `specialists-bcd.test.ts`.
