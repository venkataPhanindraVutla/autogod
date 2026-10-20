# `packages/harness/src/retriever`

**Responsibility:** Embed capability descriptions and surface at most 15 tools per turn, plus `search_tools`.

**Owning tasks:** T-009

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`. Model calls go through `ModelGateway` with the `embed` alias. This folder does not import `packages/tools` or a model SDK.

## Behaviour

`createToolRetriever` takes a `ModelGateway` and a `VectorStore`. `index` embeds each catalog description and upserts the vector under the capability id. The description is text supplied beside a `Capability`; it is not a field on `packages/capability-spec`.

`retrieve` embeds the query and returns:

- `tools`: the three core tools (`ask_user`, `observe`, `finish`) and then the nearest capabilities. Length is at most 15, so at most 12 capabilities are included. Core tools are always present, including when the catalog is empty or the cap is full. They are not capabilities and they have no tier.
- `searchTools`: the `search_tools` meta-tool, always attached and not counted in the 15.

`searchTools` queries the same index and returns at most 15 capabilities. It does not repeat the core tools. A `limit` above 15 is clamped. Ties break by capability id ascending.

Embeddings are one `gateway.complete('embed', { input })` per text. The accepted output is `{ embedding: number[] }` of finite numbers. Any other shape is `E_UNSUPPORTED`. The raw model output is not put on the error.

A batch that fails after one or more successful writes throws `E_PARTIAL`. An aborted call before any write throws `E_TIMEOUT`. An empty query, a catalog entry the capability contract rejects, or a duplicate id in one batch throws `E_UNSUPPORTED` before a model call. Re-indexing an id replaces its description and vector.

Logs record the operation, a code, and capability ids. Descriptions, queries, vectors, and store error text are not logged.

## Storage

`VectorStore` is the seam ARCHITECTURE §2's sqlite-vec adapter must implement (`upsert`, `nearest`). `createMemoryVectorStore` is the in-process cosine index. `sqlite-vec` is not installed.

## Acceptance

| Checkbox | Test |
|---|---|
| Retrieval returns ≤15 tools | `Retrieval returns ≤15 tools` |
| core tools always present | `core tools always present` |
| recall test on fixture set passes | `recall test on fixture set passes` |

Failure paths: unusable embedding per fixture capability (`each fixture capability fails closed when its embedding is unusable`), `E_PARTIAL` mid-batch, aborted retrieve (`E_TIMEOUT`), vector-store rejection on index and `search_tools`, dimension mismatch. Secrets tests use sentinels that the redactor would not hide on their own (`hunter2`, `FILEBODY_SENTINEL`).

## Safety

- No mutating capability is declared here. Indexed capabilities are returned unchanged, including tier, `dry_run`, idempotency key, and `tier_escalation`. Nothing in this folder lowers a tier.
- Descriptions and queries are not written to the logger. Errors name a capability id or use a fixed sentence.
- A query is embedded. It is not copied onto a surfaced tool, so it cannot become a tier ≥2 argument.
- The only model call is `ModelGateway.complete('embed', ...)`.
- Imports stay inside harness, `@omnis/capability-spec`, `@omnis/shared`, and `zod`.

## Questions

- Core tools use 3 of the 15 slots so `tools.length` stays ≤15. `search_tools` is the extra meta-tool. If core should sit outside the cap, semantic slots become 15 and the turn list grows by 3.
- The embed boundary `{ embedding: number[] }` lives here because gateway `output` is `unknown`. A provider that returns a different shape needs a gateway adapter, not a second client.
- `sqlite-vec` still needs to be added by the integrator. No embedding SDK is required.
