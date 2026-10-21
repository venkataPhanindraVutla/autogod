# ADR-0005 — Capability id convention

**Status:** Accepted · **Date:** 2026-10-21

Capability ids are `domain.area.verb`, with underscores only inside a segment: `native.audio.set_volume`, `dev.git.commit`, `docs.pdf.extract_text`. The code is the source of truth; golden tasks and `docs/traceability.md` follow it, and `phase1-alignment.test.ts` / `phase2-alignment.test.ts` fail if a golden id does not exist in tool code. Umbrella or family ids (`dev.docker.*`) are never used in golden tasks.
