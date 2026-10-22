# `packages/harness/src/runtime`

**Responsibility:** the task runtime (T-020): router, optional recipe replay, single-step plan or manager handoff, whole-graph policy pass, executor with the taint gate, ledger row per node, typed events.

`createTaskRuntime(options)` takes injected gateway, retriever, invoker, ledger, checkpoint store and task store. `createTaskHandlers(runtime)` binds it to the IPC methods. The daemon wires it with the real ones (`startDaemon({ runtime })`).

- Tasks persist in `openTaskStore` (graph, approvals, open question) next to the executor checkpoints. `recover()` resumes tasks that were planning or running; tasks waiting for input, confirmation or the user stay waiting.
- `killSwitch()` (daemon: SIGUSR2) aborts every unfinished task. `cancel` aborts through the executor signal.
- The read-back (`buildReadback`): `<capability id> | recipients: ... | paths: ... | urls: ... | amounts: ... | other: ...`, values deduplicated and sorted.
- Persona is not an input anywhere in this folder.
