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
