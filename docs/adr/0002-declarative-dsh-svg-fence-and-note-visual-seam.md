# 0002: Separate `dsh-svg` fence and unified `NoteVisual` seam for safe declarative SVG

Users need notes to include arbitrary explanatory diagrams (pipelines, memory layouts, geometry, state schematics) beyond the 7 fixed `dsh-plot` statistical/function charts, while preserving strict XSS safety, light/dark theming, offline HTML export, drag-reordering, right-click referencing, and `insertNote`. We introduce a dedicated ```` ```dsh-svg id="..." title="..." ```` fence alongside ```` ```dsh-plot ```` and converge both behind one `VisualBlockToken` + `NoteVisual` (`SafeThemedSvgArtifact`) seam with strict XML allowlist sanitization, per-block `#id` namespacing, and semantic CSS variables (`--atlas-*`).

## Considered Options

- **Embed SVG strings inside `dsh-plot` JSON (`"kind": "svg", "svg": "..."`)**: SVG markup is inherently multi-line and quote-heavy; forcing JSON escaping causes frequent syntax failures by models and makes notes unreadable and brittle to edit manually.
- **Permit `<foreignObject>` or inline `<style>` for rich labels and styling**: Widens the HTML/CSS XSS attack surface and allows external `url()` / `@import` leakage in both the DSH sidebar and standalone offline HTML exports.
- **Keep JS-computed light/dark palettes in React**: Prevents author-written `dsh-svg` diagrams from adapting automatically to theme switches and offline exports.

## Consequences

- Models author clean, zero-escape multi-line `<svg viewBox="...">` directly in `dsh-svg` fences, while statistical/function plots continue to use `dsh-plot`.
- Both visual kinds flow through a single multi-line fence scanner (`visual-fence.ts`), a single compilation/sanitization module (`note-visual.ts` + `svg-sanitizer.ts`), and one renderer (`NoteVisual.tsx`) bundled into both DSH sidebar and offline HTML.
- Math notation stays in titles/legends via KaTeX rather than `<foreignObject>`, and all static SVG colors inherit `.dsh-atlas` / `[data-atlas-theme="dark"]` semantic CSS custom properties.
