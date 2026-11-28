---

description: "Actionable, dependency-ordered task list for 015-unified-dsl-draft-workflow"
---

# Tasks: 统一轻量 DSL 导图工作流与专用草稿区

**Input**: Design documents from `specs/015-unified-dsl-draft-workflow/`

**Prerequisites**: `plan.md` (required), `spec.md` (required for user stories), `research.md`, `data-model.md`, `contracts/`, `quickstart.md`

**Organization**: Tasks are grouped by user story to enable independent implementation and testing of each story.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: Which user story this task belongs to (`[US1]`, `[US2]`, `[US3]`, `[US4]`)
- Exact file paths are included in every task description

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: 准备跨 DSH 与 MCP 共享的基础常量与 `.drafts/` 目录扫描隔离

- [X] T001 Export `DRAFTS_DIR = '.drafts'` and filter `name === DRAFTS_DIR` in `createHostFiles.list()`, `listMaps()`, and `listMapHeaders()` in `src/server/map-files.ts` so `.drafts/` never appears in map listings, diagnostics, or `capacity.directoryCount`
- [X] T002 [P] Filter `DRAFTS_DIR` in `createNodeStorage.port.list()` in `src/mcp/node-storage.ts` so standalone MCP listings also exclude `.drafts/`

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: 建立共享草稿路径/命名校验、无损双向 DSL 编译器、统一 6 工具 Zod schema 及宿主无关 `DraftPort` 端口

**⚠️ CRITICAL**: No user story work can begin until this phase is complete

- [X] T003 [P] Create `src/shared/draft-paths.ts` implementing `DRAFTS_ROOT = 'dsh-knowledge-maps/.drafts'`, `formatDraftDirName(topic, date, existingNames)` (`YYYYMMDD-<topic>` with `-2`/`-3` suffix, filtering `<>:"/\|?*` and control chars, max 40 chars, fallback `untitled`), `validateDraftDirName(name)` (must match `^\d{8}-(.+?)(?:-([2-9]\d*))?$`, rejecting standard UUIDs, any `-`-delimited segment with `>=12` pure hex chars, and any unbroken `>=16` ASCII alphanumeric segment mixing letters and digits while allowing hyphenated readable names like `20261129-distillation-chapter-06`), and `parseDraftRelativePath(rawPath, workspaceRoot)` (enforcing paths strictly under `dsh-knowledge-maps/.drafts/<validSubdir>/...` and rejecting `..` or outside paths)
- [X] T004 [P] Move and enhance `src/mcp/dsl.ts` into `src/shared/dsl.ts` (and remove obsolete `src/mcp/dsl.ts`) with lossless round-trip escaping for `|` (`\|`) in node titles, multi-line `summary` continuation via indented `  > ` lines, empty group preservation, cross-view `- @nodeId` and explicit `(parent: ..., center: ...)` metadata, plus `diffMapToChanges` with smart existing relation ID reuse (`(fromNodeId, toNodeId, type, label)` matching) and strict op ordering
- [X] T005 [P] Update `src/server/tools/schemas.ts` keeping internal `changesSchema` for `candidate.ts` while replacing exported external tool schemas with the unified 6-tool schemas (`listSchema`, `readSchema`, `createSchema` with `{ operationId, dsl?, dslFile?, notesDir? }`, `previewSchema` and `applySchema` with `{ mapId, expectedFingerprint, operationId?, previewToken?, dsl?, dslFile?, notesDir?, removeNoteIds?, insertNote? }`, `cleanupCreateSchema`) and removing inline `content`, `changes`, `notes`, `noteEntries`, `payloadFile`, `format`, and `migrateLegacy`
- [X] T006 Implement `DraftPort` interface (`suggestDraftDir`, `saveDslDraft`, `readDslFile` max 16 MiB, `readNotesDir` rejecting 0-byte/whitespace-only `.md` files with 4 MiB per-file and 48 MiB total caps) in `src/server/tools/draft-storage.ts` using DSH `ctx.fs` (`resolve`/`contains`/`lstat`/`stat`/`readText`/`writeText`/`deleteFile`, preferring `ctx.fs.listDir` when available with fallback to `ctx.workspaceFiles.list`, atomic `createIfAbsent` for `map.atlas.md` and `notes/.init` create+delete for empty `notes/`)
- [X] T007 [P] Implement Node.js `DraftPort` (`suggestDraftDir`, `saveDslDraft` with `open('wx')` + `mkdir('notes', { recursive: true })`, `readDslFile` max 16 MiB, `readNotesDir` with `realpath`/`lstat` symlink rejection and empty `.md` file rejection) in `src/mcp/node-storage.ts`
- [X] T008 Wire `drafts: DraftPort` into `AtlasToolEnv` and extend `AtlasToolError` constructor to serialize optional `{ draftDir?, draftFile?, notesDir? }` directly into `super(JSON.stringify({ status, message, diagnostics, ...draft }))` in `src/server/tools/engine.ts` so DSH and MCP share identical error payloads
- [X] T009 [P] Add shared unit tests for `src/shared/dsl.ts` (3-level subviews, `|` in title, multi-line summary, empty groups, `@nodeId`, smart relation ID reuse in `diffMapToChanges`, plus SC-002 35-node 3-level DSL character count `< 45%` of equivalent full JSON) and `src/shared/draft-paths.ts` (`YYYYMMDD-<topic>` formatting, `-2`/`-3` collision increment, UUID/hex/random rejection vs hyphenated readable English pass, `.drafts/` boundary parsing) in `tests/shared/dsl-and-drafts.test.ts`

**Checkpoint**: Foundation ready — user story implementation can now proceed

---

## Phase 3: User Story 1 - 工具自动建草稿区、轻量 DSL 建骨架与原生文件写正文 (Priority: P1) 🎯 MVP

**Goal**: 实现 `atlas_create` 自动建可读 `.drafts/YYYYMMDD-<主题>/` 草稿目录并落盘 `map.atlas.md` + `notes/`，失败返回 `draftFile` 供局部改错重调，长正文通过 `notesDir` 原生 `.md` 提交，且 `.drafts/` 全链路扫描隔离

**Independent Test**: 向 `atlas_create` 传入含 30+ 节点、3 层子图的 `dsl` 验证自动生成 `.drafts/YYYYMMDD-<主题>/` 并创建正式导图；注入语法错验证零正式写入并返回 `draftFile` 局部修复重试；写入含公式与 `dsh-plot` 的 `notesDir` 并提交验证无损落盘与 `.drafts/` 不出现在列表/诊断中

### Implementation for User Story 1

- [X] T010 [US1] Implement unified `atlas_create` flow in `src/server/tools/engine.ts`: enforce `readOnly` check BEFORE any `.drafts/` write; require exactly one of `dsl` or `dslFile`; auto-call `env.drafts.saveDslDraft(topic, dsl)` on inline `dsl`; read optional `notesDir`; attach `{ draftDir, draftFile, notesDir }` on validation errors so failed `dsl` creates leave zero formal directory and allow retrying same `operationId` with `dslFile`; return `{ status, operationId, mapId, affectedIds, fingerprint, draftDir, notesDir, summary }` on success
- [X] T011 [US1] Verify `.drafts/` isolation under real `LocalFileSystem` (`createHostFiles.list()`, `listMaps`, `listMapHeaders`, `capacity.directoryCount`) and DSH `DraftPort` (`saveDslDraft`, `readDslFile`, `readNotesDir`) in `tests/integration/local-files.test.ts`

**Checkpoint**: User Story 1 (MVP) independently functional and testable

---

## Phase 4: User Story 2 - 实时转译读取与基于草稿差异的局部修改 (Priority: P1)

**Goal**: 实现 `atlas_read` 实时只读转译为紧凑 `dsl` + `suggestedDraftDir`，`atlas_preview` 严格只读预演，以及 `atlas_apply` 自动落盘修改草稿、计算最小差异、拦截空 `.md` 文件并强制 `removeNoteIds` 与删除预览保护

**Independent Test**: 对含手动坐标和多篇笔记的导图分别执行 `atlas_read`、仅 `notesDir` 改 1 节点正文、`dsl` 新增子图与节点（含故意报错触发 `draftFile` 局部修复重试）、空 `.md` 拒绝、以及删除节点/`removeNoteIds` 的 `preview_required` → `atlas_preview` → `atlas_apply` 流程

### Implementation for User Story 2

- [X] T012 [US2] Update `atlas_read` in `src/server/tools/engine.ts` to always remain strictly read-only and return `{ status: 'success', mapId, title, dsl: formatAtlasDsl(snapshot.map), notes, fingerprint, notesTotal, nextCursor, suggestedDraftDir }` without writing `.drafts/` or mutating legacy files
- [X] T013 [US2] Implement unified `atlas_preview` and `atlas_apply` diff pipeline in `src/server/tools/engine.ts`: enforce mutual exclusion (`dsl` vs `dslFile`, `notesDir` vs `removeNoteIds` node overlap, `insertNote` vs all other edit fields); for `removeNoteIds` reject unknown or `dsl`-deleted nodes with `invalid_data` and treat existing nodes without a note as no-op; keep `atlas_preview` strictly read-only; in non-read-only `atlas_apply` auto-save inline `dsl` via `env.drafts.saveDslDraft` and attach `{ draftDir, draftFile, notesDir }` on errors or `preview_required`; compile minimal changes via `diffMapToChanges` + `notesDir` + `removeNoteIds`; bind `previewToken` to canonical computed `changes` hash so `dsl` → `preview_required(draftFile)` → `atlas_preview(dslFile)` → `atlas_apply(dslFile, previewToken)` matches 100%; handle `noChange: true` cleanly when no structural/note/legacy changes exist

**Checkpoint**: User Stories 1 & 2 independently functional and testable

---

## Phase 5: User Story 3 - 旧格式导图的无感读取与默认静默升级 (Priority: P2)

**Goal**: 实现旧格式导图（`v1`/`columns` 布局、旧 `dsh-plot`、旧图片链接）通过 `atlas_read` 无感只读导出为 DSL，并在 `atlas_apply` 提交时默认在同一次原子事务中静默升级（保留手动坐标与损坏旧图块），无需额外迁移开关

**Independent Test**: 准备含 `v1` 手动布局、旧 `dsh-plot`、旧图片引用及损坏旧图块的历史导图，调用 `atlas_read` 验证无写入且正常返回 DSL，再执行一次常规 `atlas_apply`（不传迁移开关）验证布局升为 `v2` 且手动坐标零偏移、合法旧图块与图片链接规范化、损坏旧图块原样保留

### Implementation for User Story 3

- [X] T014 [US3] Enable default silent legacy migration inside `atlas_apply` in `src/server/tools/engine.ts` (remove external `migrateLegacy` option): automatically invoke `planLegacyMapMigration(snapshot, isValidNormalizedPlot)`, merge migrated notes for untouched nodes, upgrade `v1`/`columns` layout to `v2` via `fillLayout(proposal.map, legacyPlan.layout, {})` (or persist `legacyPlan.layout` when membership is unchanged), keep corrupt legacy plots intact without blocking unrelated edits, and execute migration when `noChange` would otherwise occur if `legacyPlan.needsMigration` is true

**Checkpoint**: User Story 3 independently functional and testable

---

## Phase 6: User Story 4 - DSH 与外部 Agent 统一契约并保留侧栏定点插入能力 (Priority: P2)

**Goal**: 将 DSH 工具注册与独立 Stdio MCP Server 彻底瘦身为薄适配器，共用唯一 6 工具扁平 schema、保留 DSH 侧栏右键 `insertNote` 锚点插入，并统一 DSH 内置与外部全局 `SKILL.md` 编写规范

**Independent Test**: 分别在 DSH 测试 harness 与独立 MCP 子进程下核对 6 工具清单与 schema 体积（均 `< 2 KB`、零 `anyOf`/`oneOf`/`const`），验证 `.drafts/` 外路径与随机乱码目录名在两端均被拒绝，并验证 DSH `insertNote` 锚点插入与统一 `SKILL.md` 契约测试通过

### Implementation for User Story 4

- [X] T015 [P] [US4] Update `src/server/tools/index.ts` to wire DSH `createHostDrafts(ctx, scope, exec.signal, policy)` into `AtlasToolEnv`, register the unified 6 tools from `ATLAS_TOOLS`, and ensure `insertNote` works through `AtlasToolEngine` with `defineTool` schema compatibility
- [X] T016 [P] [US4] Simplify `src/mcp/schema.ts` to emit compact flat JSON Schemas for all 6 unified tools (every tool `< 2 KB`, zero `anyOf`/`oneOf`/`const`/`$defs`/`$ref`, matching `specs/015-unified-dsl-draft-workflow/contracts/atlas-tools.md`)
- [X] T017 [US4] Simplify `src/mcp/server.ts` by removing duplicated DSL/diff/payloadFile/legacy-migration glue and delegating all 6 tools directly to `AtlasToolEngine` + `createNodeAtlasEnv` (relying on `AtlasToolError.message` JSON payload directly for `isError: true` responses)
- [X] T018 [P] [US4] Rewrite `src/server/prompts/SKILL.md` and update `src/server/prompts/authoring.ts` as the single source of truth for the unified 6-tool DSL + `.drafts/YYYYMMDD-<topic>/` + `notesDir` + `removeNoteIds` + `insertNote` workflow (explicitly stating per-view 20-node limit != map limit, unlimited multi-level subviews, prohibiting direct file tool access to formal map dirs, and explaining the `dsl` → `draftFile` local edit retry flow)
- [X] T019 [P] [US4] Sync external Antigravity global skill `C:/Users/Xiao/.gemini/config/skills/mindmap/SKILL.md` directly from the unified `src/server/prompts/SKILL.md` + `externalMindmapInstructions` opening
- [X] T020 [P] [US4] Update `tests/integration/atlas-tools-internal.test.ts` (including `.drafts/` directory listing support in its mock harness) to verify the unified 6-tool DSH contract (`dsl` auto-drafting, `draftFile` retry, `notesDir` with empty-file rejection, `removeNoteIds` + preview + host approval, `insertNote`, silent legacy migration, read-only guard, and write rollback)
- [X] T021 [P] [US4] Update `tests/integration/host-contract.test.ts` to verify the unified `SKILL.md` authoring rules and bundled `lib/index.js` contract
- [X] T022 [P] [US4] Update `tests/integration/mcp-server.test.ts` to verify the unified 6-tool Stdio MCP contract (all 6 schemas `< 2 KB` with zero `anyOf`/`oneOf`/`const`, `dsl` auto-drafting + error `draftFile` retry, `notesDir` empty-file rejection, `removeNoteIds` + preview, `.drafts/` boundary & random-name rejection, default silent legacy upgrade, `--readonly` no-draft-dir check, `roots/list` & `cwd` fallback, and DSH bidirectional read compatibility)

**Checkpoint**: All 4 user stories independently functional, aligned across DSH and MCP, and verified by automated tests

---

## Phase 7: Polish & Cross-Cutting Concerns

**Purpose**: 版本同步、类型检查、全量相关测试、插件预览包构建核验与本地 Git 检查点保存

- [X] T023 Sync preview version to `0.4.7-preview.8` in `package.json` and `package-lock.json` (root `version` and `packages[""].version`) after checking `dist/previews/`
- [X] T024 Run `npm.cmd run typecheck`, `npm.cmd run pack:plugin`, and the full targeted test suite (`tests/shared/dsl-and-drafts.test.ts`, `tests/shared/legacy-migrate.test.ts`, `tests/integration/host-contract.test.ts`, `tests/integration/atlas-tools-internal.test.ts`, `tests/integration/local-files.test.ts`, `tests/integration/mcp-server.test.ts`), and inspect `dist/previews/xiao-53-dsh-mindmap-0.4.7-preview.8.tgz` via `tar -tzf` to confirm no `src/mcp/` or `scripts/mcp-server.mjs` leakage
- [X] T025 Check `git status -s` and create a clean local Git commit checkpoint for `0.4.7-preview.8` (no push, no tag, no publish)

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 (Setup)**: No dependencies — start immediately (`T001`, `T002` parallel)
- **Phase 2 (Foundational)**: Depends on Phase 1 — BLOCKS all user stories (`T003`, `T004`, `T005`, `T007`, `T009` parallelizable; `T006` depends on `T003`; `T008` depends on `T003`–`T007`)
- **Phase 3 (US1, P1)** → **Phase 4 (US2, P1)** → **Phase 5 (US3, P2)**: All edit `src/server/tools/engine.ts` sequentially (`T010` → `T012`/`T013` → `T014`)
- **Phase 6 (US4, P2)**: Depends on Phases 3–5 (`T015`, `T016`, `T018`, `T019` parallelizable; `T017` depends on `T016`; `T020`, `T021`, `T022` parallelizable after `T015`–`T018`)
- **Phase 7 (Polish)**: Depends on Phase 6 completion (`T023` → `T024` → `T025`)

### Parallel Opportunities

```text
# Phase 2 并行组 A（纯共享模块与 schema）：
T003: src/shared/draft-paths.ts
T004: src/shared/dsl.ts (迁移并补齐无损转义)
T005: src/server/tools/schemas.ts

# Phase 2 并行组 B（双端存储适配与单测）：
T006: src/server/tools/draft-storage.ts
T007: src/mcp/node-storage.ts
T009: tests/shared/dsl-and-drafts.test.ts

# Phase 6 并行组 A（双端薄适配器与单一事实来源提示词）：
T015: src/server/tools/index.ts
T016: src/mcp/schema.ts
T018: src/server/prompts/SKILL.md + authoring.ts
T019: C:/Users/Xiao/.gemini/config/skills/mindmap/SKILL.md

# Phase 6 并行组 B（三套集成测试）：
T020: tests/integration/atlas-tools-internal.test.ts
T021: tests/integration/host-contract.test.ts
T022: tests/integration/mcp-server.test.ts
```

## Implementation Strategy

### MVP First (User Story 1 + 2 Core)

1. Complete Phase 1 & Phase 2 (`.drafts/` isolation + `draft-paths.ts` + `src/shared/dsl.ts` + `DraftPort` + unified schemas)
2. Complete Phase 3 (US1: `atlas_create` auto-drafting + `notesDir`) & Phase 4 (US2: `atlas_read` DSL + `atlas_apply`/`atlas_preview` diff & empty-file protection)
3. Complete Phase 5 (US3: default silent legacy migration) & Phase 6 (US4: DSH/MCP thin adapters, unified `SKILL.md`, full integration tests)
4. Complete Phase 7 (`0.4.7-preview.8` pack, typecheck, test verification, local Git checkpoint)

## Notes

- 本特性改动 `src/shared/`、`src/server/` 及随包 `src/server/prompts/SKILL.md`，因此 Phase 7 按 `AGENTS.md` 约定递增预览版本号至 `0.4.7-preview.8` 并打包预览包，交付前执行本地 `git commit` 检查点。
- `tests/integration/dom.test.ts`、`refresh.test.ts`、`edge-routing.test.ts`、`layout-navigation.test.ts` 属于本分支既有的前端/排版用例，不在本次工具与草稿工作流改动范围内，保持不触碰。
