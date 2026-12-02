# 0003: Narrow `WorkspaceFs` seam, guarded `MapRepository`, and single-source Zod tool schemas

`dsh-mindmap` runs in two hosts—inside DSH (`ctx.fs` / `ctx.workspaceFiles` / `dsh-tools`) and as a standalone Node MCP server (`node:fs/promises` / JSON-RPC)—plus an in-memory test harness. Previously, the seam sat high above persistence rules, duplicating ~450 lines of draft allocation, size caps, BOM stripping, and legacy rescue between DSH and MCP; single-file layout/note fast-path writes bypassed `.transactions/active.json` locks; tool writes failed to evict edit caches; and MCP maintained a hand-copied tool schema table separate from Zod.

We lower the host seam to a narrow `WorkspaceFs` contract, lift all storage rules into one `AtlasStorage` module and all read/write/cache/recovery/migration lifecycle into one `MapRepository` module, require single-file fast-path writes to claim `.transactions/active.json` (while keeping receipts in memory so directories do not accumulate), and compile both DSH `ParameterSchemaSpec` and flat MCP JSON Schema (< 2 KB, no `$defs`/`oneOf`/`anyOf`) from a single Zod source.

## Considered Options

- **Keep separate DSH and Node storage implementations sharing only pure validators**: Every storage hardening fix (BOM, case-insensitive note collisions, size limits, draft probing) drifted between hosts.
- **Route every layout drag or note keystroke through full multi-file transaction folders**: Safe against races, but creates `.transactions/<opId>/result.json` churn on every edit and slows 45-node rapid dragging.
- **Emit standard Zod `toJSONSchema()` directly for MCP**: Produces `$defs` / `$ref` / `anyOf` unions that several MCP clients reject or bloat beyond compact tool budgets.

## Consequences

- DSH `ctx.fs`, Node `fs/promises`, and `InMemoryFs` are thin adapters behind `WorkspaceFs`; `AtlasStorage` and `MapRepository` are tested once across all hosts.
- `atlas_list` reads only `map.json` headers instead of full snapshots with notes and images; `migrateLegacyMap` reads each map once; every repository or tool write automatically updates or evicts the shared cache.
- DSH and MCP expose schema-identical tools compiled from `src/server/tools/schemas.ts`, eliminating manual schema drift.
