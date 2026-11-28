# Research & Architectural Decisions: 统一轻量 DSL 导图工作流与专用草稿区

**Feature**: `015-unified-dsl-draft-workflow` | **Date**: 2026-11-29

本文档汇总 Phase 0 调研结论，解决 DSH 宿主契约（`@deepseek-ai/dsh-fs` / `@deepseek-ai/dsh-tools`）、独立 Node MCP、轻量 Markdown DSL 往返无损性及专用草稿区 `.drafts/` 的关键技术决策。

---

## Decision 1: 将 DSL 编译器与草稿解析逻辑下沉至共享内核，DSH 与 MCP 共用唯一引擎

- **Decision**:
  - 将轻量 Markdown DSL 编译器（`parseAtlasDsl`、`formatAtlasDsl`、`diffMapToChanges`）从 `src/mcp/dsl.ts` 迁至 `src/shared/dsl.ts`；
  - 新增纯逻辑模块 `src/shared/draft-paths.ts`，统一负责草稿目录命名规范化（`YYYYMMDD-<导图主题简名>`、同名 `-2`/`-3` 递增、非法字符过滤、随机乱码/UUID 拒绝规则与 `.drafts/` 相对路径解析）；
  - 在 `AtlasToolEnv` 新增宿主无关的 `DraftPort` 接口，由 DSH 侧（`src/server/tools/draft-storage.ts`，基于 `ctx.fs`）与 MCP 侧（`src/mcp/node-storage.ts`，基于 `node:fs`）分别实现；
  - `AtlasToolEngine`（`src/server/tools/engine.ts`）统一承载全部 6 个工具的业务逻辑，移除 `src/mcp/server.ts` 中重复的 DSL/diff/legacy 胶水代码。
- **Rationale**:
  - 彻底消除 DSH 与外部 MCP 两端漂移：两端 100% 共用工具 schema、DSL 语法、草稿校验、差异计算、删除预览护栏与旧格式静默升级。
  - 保留既有 `src/server/tools/candidate.ts`、`src/server/transaction.ts` 和 `src/server/map-files.ts` 作为底层验证与事务引擎，复用已经过故障注入验证的多文件回滚能力。
- **Alternatives Considered**:
  - *仅在 `src/mcp/` 保留 DSL、DSH 维持旧 JSON*：被否决，会导致 DSH 继续低效生成四表 JSON 且两份 `SKILL.md` 长期漂移。
  - *重写 `candidate.ts` 直接操作 DSL*：被否决，`candidate.ts` 已有完备的结构约束和删除清单追踪，通过 `diffMapToChanges` 产出标准 ops 喂给 `candidate.ts` 风险最低、代码最少。

---

## Decision 2: `dsh-knowledge-maps/.drafts/` 命名规范校验与 DSH `ctx.fs` 目录创建适配

- **Decision**:
  - **目录名生成规则**（`formatDraftDirName(topic, date, existingNames)`）：
    - 日期前缀使用本地日期 `YYYYMMDD`（8 位数字）；
    - `<导图主题简名>` 来自 DSL 首行 `# 标题`（修改既有导图时若 DSL 无标题回退使用原 `map.title`，仍缺失回退 `untitled`），替换 Windows/POSIX 文件系统非法字符（`<>:"/\|?*` 及控制字符）为 `-`，折叠连续空白和连字符，截断至最多 40 个字符；
    - 若目标名已存在（忽略大小写，适配 Windows NTFS），顺序尝试 `-2`、`-3`……直至找到空位；并发写 `map.atlas.md` 时使用 `createIfAbsent`（`O_CREAT | O_EXCL`）抢占，冲突则重试下一个递增后缀。
  - **目录名校验规则**（`validateDraftDirName(name)`，用于校验 AI 传入的 `dslFile` / `notesDir`）：
    - 必须匹配 `^\d{8}-(.+?)(?:-([2-9]\d*))?$`，其中日期为合法 `YYYYMMDD`；
    - `<主题简名>` 不能为空、不能含路径分隔符或非法字符，且**拒绝纯随机乱码模式**：标准 UUID（`8-4-4-4-12` 十六进制）、任意按 `-` 切分的单段为 `>=12` 位连续纯十六进制串（如 `a1b2c3d4e5f6...`），或任意单个不含 `-` 且同时混含字母与数字的 `>=16` 位 ASCII 连续串（不误杀带连字符的合法英文主题如 `20261129-distillation-chapter-06`）。
  - **DSH `ctx.fs` 创建空 `notes/` 目录适配**：
    - 经核查 `node_modules/@deepseek-ai/dsh-fs/lib/types/index.d.ts`，`@deepseek-ai/dsh-fs` 暴露 `resolve`/`contains`/`stat`/`lstat`/`readText`/`listDir`/`writeText`/`deleteFile`，不提供独立 `mkdir` 方法，而是由 `writeText` 自动创建缺失父目录。
    - 因此在 DSH 侧 `saveDslDraft` 创建 `.drafts/<dir>/notes/` 时，先以 `createIfAbsent` 写入 `.drafts/<dir>/notes/.init` 再立即用返回的 `version` 调用 `deleteFile` 移除 `.init`（若底层 mock 文件系统不支持目录留空也不报错，目录将在 AI 首次写 `notes/<nodeId>.md` 时自动创建）；在 Node MCP 侧直接使用 `fs.mkdir(..., { recursive: true })`。
- **Rationale**:
  - 既满足 DSH 官方 `ctx.fs` 契约，不绕过 `ctx.fs` 直接调用裸 `node:fs`，又保证在真实本地磁盘上 `notes/` 目录立即可用。
- **Alternatives Considered**:
  - *在 DSH 侧直接导入 `node:fs` 调 `mkdir`*：被否决，违反项目宪章第四条（必须遵守 DSH 官方 `ctx.fs` 契约与沙箱边界）。
  - *留着 `.gitkeep` 在 `notes/` 中*：不如立即删除干净（虽然只读 `*.md` 也会忽略它，但删掉 `.init` 让目录保持纯空更整洁）。

---

## Decision 3: 轻量 DSL 特殊字符无损往返（Lossless Round-Trip）

- **Decision**:
  - 在 `src/shared/dsl.ts` 中对 `formatAtlasDsl` / `parseAtlasDsl` 补齐特殊字符安全转义：
    - 节点标题中若出现 `|` 或 `-> sub:`，在导出时将 `|` 转义为 `\|`；解析节点行时按**第一个未转义的 `|`** 分割头部与摘要，并还原头部中的 `\|` 为 `|`；
    - 节点摘要若包含多行换行，导出时首行跟在 `| ` 后、后续行以缩进 `  > ` 续行，解析时将连续多行 `>` 还原为 `\n`（保留原多行语义，单行摘要不产生额外换行）；
    - 视图标题若尾部恰好以 `(of ...)` / `(parent: ...)` 结尾，导出时始终显式输出规范括号后缀，确保解析边界无歧义；
    - 空分组（`occurrences` 中暂无成员的 `group`）与跨视图共享节点（`- @nodeId` + 视图 `parent: ...`）在 `formatAtlasDsl` 与 `parseAtlasDsl` 间 100% 往返一致。
- **Rationale**:
  - 满足 `FR-005` 与 Edge Cases 要求，确保历史旧图及含数学符号（如绝对值 `|x|`）的标题/摘要往返转译零丢失。
- **Alternatives Considered**:
  - *直接将换行替换为空格、忽略标题里的 `|`*：被否决，会导致含 `|x|` 标题或两行摘要的旧图在 `atlas_read` → `atlas_apply` 后发生意外截断或无故改动。

---

## Decision 4: `atlas_preview` 严格只读与 `atlas_apply` 失败草稿保留语义

- **Decision**:
  - **`atlas_read` 与 `atlas_preview` 永远不写盘**（不调用 `saveDslDraft`）：
    - `atlas_read` 通过只读 `drafts.suggestDraftDir(map.title)` 扫描 `.drafts/` 目录并计算下一个不重名路径作为 `suggestedDraftDir` 返回；
    - `atlas_preview` 若收到行内 `dsl`，仅在内存中解析与 diff（不落盘草稿）；若收到 `dslFile`，只读解析并 diff；
  - **`atlas_create` 与 `atlas_apply` 仅在非只读模式下收到行内 `dsl` 时自动落盘草稿**：
    - 首先检查 `env.readOnly`（只读会话立即抛 `permission_denied`，绝不创建 `.drafts/`）；
    - 其次调用 `env.drafts.saveDslDraft(topic, dsl)` 将原始文本写入 `.drafts/YYYYMMDD-<主题>/map.atlas.md` 并建好 `notes/`；
    - 若随后解析失败、结构校验失败、`version_conflict` 或 `preview_required`，在返回的错误 JSON（`AtlasToolError`）中附带 `draftDir`、`draftFile`、`notesDir` 字段，方便 AI 立即 `edit_file(draftFile)` 或直接用 `dslFile: draftFile` 调用 `atlas_preview`！
    - **预览令牌一致性**：`atlas_preview` 与 `atlas_apply` 对同一份目标变更计算的 `preview.request` 摘要基于**解析 diff 后的标准 `changes` 数组**（而非原始 `dsl` vs `dslFile` 字段名），因此先传 `dsl` 触发 `preview_required` 拿到 `draftFile`，再以 `dslFile: draftFile` 调 `atlas_preview` 并以 `dslFile: draftFile` + `previewToken` 调 `atlas_apply` 将 100% 匹配！
- **Rationale**:
  - 严格保持 `readOnlyHint: true` 语义，并打通“初次传 `dsl` → 遇删除被拦截并落盘 `draftFile` → 传 `dslFile` 调 `atlas_preview` → 传 `dslFile + previewToken` 调 `atlas_apply`”的零重复输出闭环。
- **Alternatives Considered**:
  - *在 `atlas_preview` 里也自动保存草稿*：被否决，违反 `FR-007` 只读工具不写盘契约。

---

## Decision 5: 旧格式默认静默升级与空笔记文件强拦截

- **Decision**:
  - `atlas_apply` 在非只读模式下提交任意合法变更时，默认执行 `planLegacyMapMigration(snapshot, isValidNormalizedPlot)`，将未在本次修改的旧节点笔记迁移结果与旧 `v1`/`columns` 布局升级合并入**同一次原子事务**，对外不再暴露 `migrateLegacy` 开关；
  - 若 `atlas_apply` 提交的草稿与当前正式导图在结构和正文上完全一致：
    - 若存在待升级旧格式（`legacyPlan.needsMigration === true`），仍执行原子升级落盘并返回升级后的新 `fingerprint`；
    - 若不存在待升级旧格式，直接返回 `noChange: true`（不写盘）。
  - `readNotesDir` 读取 `notesDir` 下顶层 `*.md` 文件时，若任意文件内容 `trim().length === 0`（0 字节或纯空白），立即抛出 `invalid_data` 并附该 `.md` 文件路径；清空节点正文仅允许通过 `removeNoteIds: string[]` 显式传入，且若同一 `nodeId` 同时出现在 `notesDir` 与 `removeNoteIds` 中直接报 `invalid_data`。
- **Rationale**:
  - 彻底消除 AI 记忆迁移开关的负担，同时在接口层 100% 阻断空 `.md` 文件误删已有长笔记的风险。
- **Alternatives Considered**:
  - *保留 `migrateLegacy` 布尔参数*：被否决，增加概念分叉，AI 容易遗漏。

---

## Decision 6: `.drafts/` 目录全链路扫描隔离

- **Decision**:
  - 在 `src/server/map-files.ts` 中导出常量 `DRAFTS_DIR = '.drafts'`；
  - 在 `createHostFiles.list()`、`createNodeStorage.port.list()`、`listMaps()`、`listMapHeaders()` 中全部过滤 `name === DRAFTS_DIR`；
  - 在 `mapPath(id, path)` 中本身正则 `^[A-Za-z0-9_-]+$` 已天然拒绝 `.drafts` 作为地图 ID，双重保证 `.drafts/` 永远不会被当作地图读取、编辑、回收站删除或计入 `capacity.directoryCount`。
- **Rationale**:
  - 防御纵深：即使外部调用方自定义了 `MapFilePort.list()` 实现，`listMaps` 与 `listMapHeaders` 仍会跳过 `.drafts`。
