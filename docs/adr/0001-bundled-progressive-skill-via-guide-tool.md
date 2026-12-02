# 0001: Deliver bundled progressive skill guides via `atlas_guide` instead of MCP upfront injection or loose files

DSH packages `dsh-mindmap` into bundled JavaScript (`lib/index.js`), registers skills through `ctx.skills.register()` as a single string, and sandboxes agent file access to the user's workspace, while external MCP clients may also load a user's own skill directory. We therefore keep a single progressive skill folder (`src/server/prompts/mindmap/`) as the sole authoring source, inline all files at build time, keep MCP `initialize.instructions` to a short pointer (with `--no-instructions` opt-out), and expose the topic manuals through a dedicated read-only `atlas_guide` tool shared by both DSH and MCP.

## Considered Options

- **Monolithic `initialize.instructions` injection**: Injecting the full manual on MCP `initialize` polluted unrelated sessions and collided with external progressive skills in the same model context.
- **Loose `references/*.md` files via `resourceBase`**: Fails in DSH sandboxes where agent file tools cannot read outside the workspace into plugin installation folders.
- **MCP `resources` only**: Works only for MCP clients and cannot serve DSH's native `ctx.skills` runtime.

## Consequences

- Both DSH and MCP expose 7 uniform `atlas_*` tools (`atlas_guide` plus the 6 map tools), keeping authoring delivery behind one seam.
- Editing `src/server/prompts/mindmap/*.md` takes effect immediately for source-run MCP (`scripts/mcp-server.mjs`) and bundles cleanly into `lib/index.js` on plugin build.
