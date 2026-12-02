# 0004: Replace 19-op change pipeline with direct-diff `ProposalCompiler` and view-scoped tool protocol

Previously, DSL updates had already parsed a complete target map yet detoured through a 500-line legacy 19-op pipeline (`diffMapToChanges` -> `changesSchema` -> `candidate` -> `warnings.ts` op switch, which also missed `delete_view`). Meanwhile, `dsl.ts` failed on the first syntax error and split pipes inside LaTeX math (`$|x|$`, `$\|w\|_2^2$`), `atlas_read` returned the full map DSL even when `viewIds` was supplied, `operationId` was mandatory even for one-shot writes, and destructive changes required 3 tool round-trips (`apply -> preview_required -> preview -> apply`).

We consolidate math-aware multi-error DSL parsing, view-scoped partial merging, direct `(beforeSnapshot, target)` diffing, unified unbound-subgraph/visual validation, and file:line-addressed non-blocking `P0` diagnostics into a single deep `ProposalCompiler` module, while evolving the tool protocol to support view-scoped DSL read/write (`viewIds`), optional `operationId`, and two-step delete confirmation (`preview_required` directly returning `removals` and a bound `previewToken`).

## Considered Options

- **Keep the 19-op intermediate representation and patch `delete_view` / math escaping**: Preserves an artificial round-trip where full-target DSL is decomposed into ops and replayed back into a full map, multiplying maintenance surface across schemas, candidate execution, and warning attribution.
- **Make `indented_dsh_plot` and `invalid_katex_syntax` hard blocking errors**: Risks aborting large map writes over a single formatting slip; instead we keep them as non-blocking `P0` soft warnings enriched with exact `file:line` locations so the map saves cleanly and the agent can fix them immediately.
- **Break backward compatibility by removing full-map DSL or standalone `atlas_preview`**: Would break existing callers and tests; full-map defaults, explicit `operationId` idempotency, and standalone `atlas_preview` remain 100% supported.

## Consequences

- `candidate.ts`, `warnings.ts`, `changesSchema`, and `diffMapToChanges` are permanently deleted; `MapRepository` handles single-node UI edits directly without touching tool proposal logic.
- Agents can write natural LaTeX pipes (`$|x|$`, `$\|w\|_2^2$`, `$P(A|B)$`) in DSL fields without `\lvert`/`\lVert` workarounds, receive all syntax/structure errors in one pass with `dsl:<line>`, edit a single subgraph via `viewIds`, omit `operationId` on first attempts, and confirm deletions in 2 round-trips.
