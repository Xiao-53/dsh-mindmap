# dsh-mindmap

A workspace-backed mind-map workspace integrated into DSH's right sidebar and exposed to external agents via MCP, organized around drill-down views, Markdown notes, and native SVG visuals.

## Language

**Authoring Policy**:
The single canonical set of rules, allowed enums (categories and icons), identifier grammar, and quality thresholds governing how a **Knowledge Map** is created and evaluated.
_Avoid_: Prompt rules, hardcoded limits

**Progressive Skill**:
A compact task router paired with topic-scoped **Guide** documents so an agent loads only the instructions needed for its current task.
_Avoid_: Monolithic prompt, inline manual

**Guide**:
A focused authoring manual for one **Guide Topic** (`create`, `edit`, or `plots`), retrieved on demand via `atlas_guide` rather than injected upfront into every session.
_Avoid_: Reference dump, system prompt

**Guide Topic**:
The canonical key selecting a **Guide** (`create`, `edit`, or `plots`).
_Avoid_: Section name, doc path

**Knowledge Map**:
A persisted workspace folder containing a structured graph of nodes, views, relations, per-node Markdown notes, and derived layout coordinates.
_Avoid_: Diagram file, JSON blob

**Subgraph**:
A child view linked from a parent node that expands a black-box parent concept into white-box atomic nodes while keeping the parent's note as its overview.
_Avoid_: Nested page, sub-canvas

**Note Visual**:
A native SVG block embedded inside a node's Markdown note—either a structured data chart (`dsh-plot`) or a static declarative diagram (`dsh-svg`)—sharing drag-reordering, right-click referencing, navigation jump-back, theming, and offline HTML export.
_Avoid_: Chart widget, embedded image

**Visual Block Token**:
A fenced visual block scanned from note Markdown, carrying its kind (`plot` or `svg`), identifier, title, raw body, source offsets, and indentation diagnostics.
_Avoid_: Plot fence, regex match

**Safe Themed SVG Artifact**:
The sanitized, namespace-isolated SVG output compiled from a **Note Visual**, paired with its title, plain-text summary, optional legend or data table, and diagnostics.
_Avoid_: Raw SVG markup, chart DOM

**Edge Routing**:
The single routing model owning node port placement, head-on inline arch selection, curve and straight-line geometry, arrow endpoints, relation pill avoidance, and proxy edge evaluation for layout scoring.
_Avoid_: Edge helper, curve utils

**Proxy Edge Sample**:
A lightweight quartile polyline and obstacle classification emitted by **Edge Routing** so layout scoring evaluates candidate placements using the same routing rules.
_Avoid_: Approximate line, inline proxy

**Default Card Geometry**:
The canonical default node card width and fallback height shared across layout calculation and canvas rendering.
_Avoid_: Hardcoded card size, magic 236/130

**Workspace Filesystem**:
The narrow host-agnostic filesystem seam enforcing workspace containment, conditional reads/writes, and conditional deletes across DSH, standalone MCP, and in-memory test adapters.
_Avoid_: Storage port, FS helper

**Atlas Storage**:
The single canonical set of persistence rules above **Workspace Filesystem**, governing path isolation, draft directory allocation, file size limits, BOM normalization, case-insensitive note uniqueness, and legacy library rescue.
_Avoid_: Host files, node storage

**Map Repository**:
The single persistence authority coordinating lightweight map header listing, cached snapshot reads, concurrency-guarded single- and multi-file writes, single-pass legacy migration, crash recovery, permanent deletion, and automatic cache eviction.
_Avoid_: Map service, edit helper

**Guarded Fast Path**:
A single-file write path for layout or existing-note updates that still acquires the cross-process map lock and rolls back on failure while keeping receipts in memory to avoid per-edit transaction directory buildup.
_Avoid_: Lockless write, direct write

**Reading Controller**:
The single framework-agnostic session coordinator for an opened **Knowledge Map**, owning document loading, external refresh, editing lifecycle, single-source layout drag state, navigation transitions, reference jump-back, and leave guards.
_Avoid_: Reading hooks, pane state bundle

**Leave Guard**:
The pre-navigation gate that flushes pending edits and uncommitted layout drag drafts before switching maps, returning to the library, closing a tab, or handling external navigation.
_Avoid_: Exit prompt, save hook

**Semantic Theme Tokens**:
The shared CSS custom property vocabulary governing both interface chrome and embedded **Note Visual** graphics across light mode, dark mode, and offline HTML export.
_Avoid_: Dark overrides, inline palette

**Proposal Compiler**:
The single compiler translating authoring inputs (full or view-scoped DSL, note updates, note removals, or anchored insertions) into a validated candidate **Knowledge Map**, file mutation plan, removal impact list, and incremental quality warning report via direct before/after snapshot diffing.
_Avoid_: Change ops, diff-to-changes pipeline, candidate engine

**View-Scoped Partial DSL**:
A compact DSL slice representing one or more selected views of an existing **Knowledge Map**, enabling targeted reads and edits of those views while preserving all untouched views, nodes, and relations.
_Avoid_: Partial patch, fragment text

**Two-Step Delete Confirmation**:
The mutation confirmation flow in which a destructive `atlas_apply` call immediately returns `preview_required` together with the computed removal list and a bound confirmation token so the caller can confirm directly on the next `atlas_apply` call without an extra preview round-trip.
_Avoid_: Three-step preview, delete lock
