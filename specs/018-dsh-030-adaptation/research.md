# Research: DSH 0.3.0-rc.2+ 宿主适配与运行时升级

**Feature**: `018-dsh-030-adaptation` | **Date**: 2026-12-14 | **Target Host**: DSH `0.3.0-rc.2` (`>=0.3.0-rc.2 <0.4.0-0`)

本文档记录针对 `deepseek-ai/deepseek-harness@dsh-v0.3.0-rc.2` 上游源码、官方升级指南（`v0.2.2-rc.4` → `v0.3.0-rc.2`）及 npm 发行包的实证调研结果，作为 [plan.md](./plan.md) 的唯一技术依据。

---

## R1. 版本声明、Node.js 与共享依赖对齐

- **Decision**:
  - `package.json` 版本升至 `0.5.0-preview.1`（开发与预览验证阶段）或 `0.5.0`（正式交付由用户指定），明确划分 `0.4.x`（DSH 0.2.x）与 `0.5.x`（DSH 0.3.x）。
  - `engines.dsh` 设为 `">=0.3.0-rc.2 <0.4.0-0"`；`engines.node` 设为 `"^24.22.3 || >=26.13.1"`。
  - `peerDependencies` 更新为：
    - `@deepseek-ai/cordis`: `"~4.2.0"`
    - `@deepseek-ai/dsh-client-store`: `">=0.3.0-rc.2 <0.4.0-0"`
    - `@deepseek-ai/dsh-error`: `">=0.3.0-rc.2 <0.4.0-0"`（新增，用于 `HarnessError` 跨宿主 `instanceof` 识别）
    - `@deepseek-ai/dsh-skill`: `">=0.3.0-rc.2 <0.4.0-0"`
    - `@deepseek-ai/dsh-tools`: `">=0.3.0-rc.2 <0.4.0-0"`
    - `@deepseek-ai/dsh-typert-protocol`: `">=0.3.0-rc.2 <0.4.0-0"`
    - `react`: `"^19.3.1"`
    - `react-dom`: `"^19.3.1"`（新增，与 `build.mjs` external 声明对齐）
    - `zod`: `"^4.0.0"`
  - `devDependencies` 中全部 `@deepseek-ai/dsh-*` 升级至 `"0.3.0-rc.2"`，新增 `@deepseek-ai/dsh-client-ui-theme`、`@deepseek-ai/dsh-error`、`@deepseek-ai/dsh-session-store`（按测试与类型检查需要）；`react` / `react-dom` 升至 `"^19.3.1"`，`@types/react` / `@types/react-dom` 升至 `"~19.3"`，`@deepseek-ai/cordis` 升至 `"~4.2.0"`。
  - `dsh.client.inject` 移除静态链接库 `@deepseek-ai/dsh-client-store`，补充 `@deepseek-ai/dsh-client-ui-theme`。
- **Rationale**:
  - 上游 `@deepseek-ai/dsh@0.3.0-rc.2` 根清单确认：`engines.node` 为 `^24.22.3 || >=26.13.1`，`@deepseek-ai/cordis` 为 `4.2.0`（`~4.2.0`），前端提供 `react@^19.3.1` / `react-dom@^19.3.1`。
  - 上游 `dsh-version.md` 明确规则：SemVer 匹配开启 `includePrerelease: true`，`<0.4.0-0` 可精确拒绝 `0.4.0-alpha/rc` 与 `0.4.0`，而 `>=0.3.0-rc.2` 可正确接受 `0.3.0-rc.2`、`0.3.0`、`0.3.1` 且拒绝 `0.3.0-rc.1` 与 `0.2.2`。
  - 上游 `v0.2.3-alpha.2/client-packages-dynamic-plugins` 确认 `@deepseek-ai/dsh-client-store` 仍由外壳静态链接，不再作为 `dsh.client.inject` 的动态插件边声明（对照官方 `ui-sidebar-right/package.json` 证实）。
- **Alternatives considered**:
  - 尝试单包兼容 0.2.x + 0.3.x：已否决。React 18 与 React 19 运行时及类型不兼容，Cordis 4.1 与 4.2 边界不同，维护成本高且违背用户已确认的“直接切到面向 `0.3.0-rc.2+`”决定。

---

## R2. React 19 运行时与构建产物外置（`external`）修复

- **Decision**:
  - 在 `scripts/build.mjs` 的客户端打包配置中，将 `external` 扩充为 `['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis', '@deepseek-ai/dsh-client-store', 'zod']`。
  - 离线导出入口（`src/client/offline.tsx`）继续打成独立浏览器 IIFE（内联 React 19 + ReactDOM 19，不依赖宿主模块表）。
  - 将 `src/client/` 下 16 处无参 `useRef<T>()` 全部改为 `useRef<T | undefined>(undefined)`。
  - 将 `src/client/AtlasPane.tsx` 中的 `@deepseek-ai/dsh-client-ui-slots` 导入统一为 `@deepseek-ai/dsh-client-ui-slots/client`。
- **Rationale**:
  - 实查 `src/client/components/MarkdownNoteEditor.tsx:2` 和 `src/client/components/NodeEditor.tsx:2` 均从 `react-dom` 导入 `createPortal`；此前 `scripts/build.mjs:76` 漏掉了 `react-dom`，导致 esbuild 把 `react-dom` 副本打进了 `lib/client.js`。
  - 上游 `packages/client/web/src/platform.ts` 中 `PLATFORM_MODULES` 明确提供 `'react'`、`'react/jsx-runtime'`、`'react-dom'`、`'react-dom/client'`，且 `react-19-client-runtime` 升级指南明确要求全部保持 external，避免 React 19 内部 dispatcher 冲突。
  - 全局扫描证实 `src/` 不存在 `findDOMNode`、`defaultProps`、`propTypes`、字符串 ref 或全局 `JSX.Element`，仅 16 处无参 `useRef<T>()` 需要适配 `@types/react@19.3`。
- **Alternatives considered**:
  - 在客户端移除 `react-dom` 依赖：不可行，因为 CodeMirror 内部挂载体（`hosts`/`plots` DOM 节点）仍需 `createPortal` 渲染内嵌原生 SVG 图块组件。

---

## R3. 宿主原生主题同步（`props.useTheme`）

- **Decision**:
  - 在 `package.json` 的 `dsh.client.inject` 添加 `@deepseek-ai/dsh-client-ui-theme`，并在 `src/client/index.tsx` 的顶层 `inject` 列表添加 `'theme'`。
  - 在 `src/client/AtlasPane.tsx` 中通过 `props.useTheme(s => s.active.colorScheme)` 订阅宿主解析后的明暗色系（`'light' | 'dark'`），传入重构后的 `useAtlasTheme(offline, hostTheme)`。
  - 保留用户侧栏内临时手动切换能力：当 `hostTheme` 变化时自动清除临时 `override` 恢复与宿主同步；离线模式（`offline = true`）以及未注入 `useTheme` 的独立单测继续保留 `localStorage` + `prefers-color-scheme`（或 `data-ds-dark-theme`）路径。
- **Rationale**:
  - 上游 `packages/client/ui-theme/src/client/index.ts` 证实：`ui-theme` 在提供 `theme` 服务前向所有 Slot scope 发布全局标准 prop `useTheme: SnapshotSelectorHook<ThemeSnapshot>`，且文档明确要求分支判断只读 `active.colorScheme`（不读 `preference` 或主题 `id`），并要求读取它的插件 `inject` `'theme'`。
  - 脱离 `MutationObserver(document.body, ['data-ds-dark-theme'])` 可避免对宿主私有 DOM 属性的隐式耦合，同时天然兼容未来脚本隔离（Script Realm）环境。
- **Alternatives considered**:
  - 继续仅依赖 `document.body[data-ds-dark-theme]`：虽在非隔离模式暂未失效，但与 `FR-008a` 和上游 `theme-standard-prop` 指南不符，且在脚本隔离下不可靠。

---

## R4. 宿主托管样式（`meta().stylesheets`）与文档浮层（`useDocumentPortal`）

- **Decision**:
  - 将 `atlas.css`、`dark.css` 和内嵌 WOFF2 字体的 `mathCss` 从 `src/client/index.tsx` 的手动 `document.head.append(style)` 迁移至 `scripts/build.mjs` 输出的 `window.__ModuleLoader__.load({ id, factory, meta })` 中的 `meta: () => ({ stylesheets: { ... } })`。
  - 拆分为 3 个独立键注册到 `stylesheets`：`src/client/styles/atlas.css`、`src/client/styles/dark.css`、`src/client/styles/katex-math.css`，便于宿主 `DocumentStyles` 按路径标记 `<style data-plugin="@xiao-53/dsh-mindmap" data-path="...">` 并在异常时隔离单张表。
  - 将 `MarkdownNoteEditor.tsx` 中挂载到 `document.body` 的正文右键浮动菜单（`.note-position-menu`）通过 `AtlasPane` 透传的 `useDocumentPortal()` 渲染（若离线或测试未提供则降级为 `createPortal(..., document.body)`）；同时在 `DocumentPortal` 内层包裹 `.dsh-atlas-shell` / `data-atlas-theme` 属性以确保主题变量与样式作用域在主文档 `body > [data-document-portal][data-plugin="..."]` 下正常命中。
  - CodeMirror 内部挂载的图块（`MarkdownNoteEditor.tsx` 的 `hosts`、`NodeEditor.tsx` 的 `plots`）仍在 `.dsh-atlas` / `[data-plugin="..."]` 子树内部，继续使用 `createPortal(node, hostElement)` 即可保留样式作用域。
- **Rationale**:
  - 上游 `packages/client/ui-renderer/src/client/styles/document-styles.ts` 与 `packages/util/package-manifest/src/client-module.ts` 证实：`DocumentStyles` 同步读取 `record.meta().stylesheets[path].text({ asset })` 并自动随模块卸载/HMR 回收 `<style>` 节点；当 `record.isolation.style` 为真时调用 `scopeStylesheet()` 包进 `@scope ([data-plugin="..."]) to ([data-plugin]:not([data-plugin="..."]))`。
  - 上游 `packages/client/ui-renderer/src/client/document-portal.tsx` 证实：`useDocumentPortal()` 返回的 `<Portal>` 会在 `document.body` 下创建带 `data-document-portal` 和来源 `data-plugin` 的 `display: contents` 容器，使脱离原 DOM 树的浮层在开启样式隔离时仍能匹配本包样式。
  - **已知浏览器规范边界（需在验证阶段实测记录）**：`src/client/styles/` 无 `@import`/`@namespace`（能通过 `style-scope.ts` 校验），但 `katex-math.css` 包含 `@font-face`、`atlas.css` 包含 `@keyframes`。在 Chromium 启用 `style` 隔离（`@scope`）时，需在真机中实测验证 `@font-face` 与 `@keyframes` 是否正常生效；若浏览器限制 `@scope` 内的 `@font-face`，须在验收记录中如实标注并在未隔离默认模式下确认 100% 正常。
- **Alternatives considered**:
  - 继续在 `apply()` 中手动 `document.head.append(style)`：无法被宿主 `DocumentStyles` 感知，且开启 `style` 隔离时不受宿主管理，不符合 `FR-008b`。

---

## R5. 新版无草稿竞态的引用插入（`SessionInput.addReferences`）

- **Decision**:
  - 在 `src/client/register-sidebar.tsx` 的 `slots.register` `inject` 中，将向 `AtlasPane` 暴露的引用插入能力改为基于 `SessionInput.addReferences` + `canInsertReferences`：
    - 校验 `!binding || sessions.binding(sessionId) !== binding || ctx.sidebarRight.mounted.getSnapshot() !== sessionId`；
    - 调用 `const input = ctx.conversation.input.for(binding.ctx)`；
    - 先检查 `input.canInsertReferences()`，再调用 `input.addReferences([ref])`。
  - 相应简化 `src/client/insert-reference.ts`、`src/client/reading-controller.ts`、`src/client/hooks/useReadingController.ts` 与 `src/client/AtlasPane.tsx`：移除对 `inputActions.captureInsertion()` 和 `TokenSpan`/`draftRev` 的依赖；待重试状态 `PendingInsertion` 仅保留 `{ snapshot, sessionId, workspaceKey }`，失败时保留并提示用户回到原会话和原工作区后手动重试。
- **Rationale**:
  - 实查上游 `packages/client/ui-conversation/src/client/input/facade.ts` 与 `editor/runtime.ts` 源码确认：
    - `SessionInput.addReferences(references: readonly ReferenceInsert[]): boolean` 先检查 `canInsertReferences()`（涵盖 disposed、提交冻结期、已删除或不可续跑子智能体、composer block 锁定），再调用 `draftEditor.insertFileReferences(references)`；
    - `insertFileReferences` 对任意 `ReferenceInsert`（**不限制 `source`，完全支持 `source: 'dsh-mindmap'`**）执行：`at = projection.selection?.end ?? projection.detectText.length`，在 `{ start: at, end: at }` 插入引用芯片并自动补空格、保留原选中文本、使用 `PASTE_TAG` 形成单步可撤销编辑，且不依赖任何过期的 `draftRev`。
  - 100% 精准满足 `spec.md` 故事 2 第 1 项与 `FR-008c`。
- **Alternatives considered**:
  - 保留旧版 `insertReference(ref, span)`：存在 `draftRev` 过期导致草稿刚被编辑后插入失败的竞态问题，且需要从 `inputActions.captureInsertion` 提前抓取 span，已不如 `addReferences` 稳健。

---

## R6. 工具结构化错误（`HarnessError`）与取消透传

- **Decision**:
  - 新增 `@deepseek-ai/dsh-error` 为 `peerDependencies`（`>=0.3.0-rc.2 <0.4.0-0`）与 `devDependencies`（`0.3.0-rc.2`）。
  - 保持 `src/server/tools/engine.ts` 与 `src/mcp/` 完全独立无 DSH 依赖（`AtlasToolError` 保持原有 JSON `message` 构造，完整携带 `status`、`message`、`diagnostics`、`draftDir`、`draftFile`、`notesDir`、`expectedFingerprint`、`affectedIds`、`removals`、`previewToken`）。
  - 在 `src/server/tools/index.ts`（DSH 工具适配层）新增轻薄子类 `DshAtlasToolError extends HarnessError`：
    - 若捕获到取消异常（`exec.signal.aborted` 且异常为 `exec.signal.reason` 或 `error.name === 'AbortError'`），**原样重新抛出，绝不包装**，以便宿主 `ToolExecutionPipeline` 标记为 `ABORTED`；
    - 若捕获到 `AtlasToolError`，包装为 `new DshAtlasToolError(err.message, err.code, { cause: err })`（并将 `name` 保持为 `'AtlasToolError'` 或清晰子类名），使宿主 `errorInfo(error)` 通过 `instanceof HarnessError` 识别 `{ name, code }`，同时 `error.message` 原样保留完整业务 JSON 给智能体。
- **Rationale**:
  - 实查上游 `packages/util/error/src/index.ts` 与 `packages/core/tools/src/pipeline.ts` 源码确认：
    - `HarnessError` 位于轻量化独立包 `@deepseek-ai/dsh-error`（`@deepseek-ai/dsh-llm` 仅转导出它），构造函数为 `constructor(message: string, code: string, options?: ErrorOptions)`；
    - `pipeline.ts` 仅当 `error instanceof HarnessError` 时保留结构化 `{ name: error.name, code: error.code }`，并把 `error.message` 作为工具失败内容返回给模型；
    - 当调用已取消且抛出 `AbortError`（或 signal.reason）且非 `HarnessError` 时，`pipeline.ts` 自动归类为 `TOOL_ABORTED` (`ABORTED`)。
- **Alternatives considered**:
  - 让 `engine.ts` 直接继承 `HarnessError`：会污染独立 MCP Server 的零 DSH 运行时依赖边界，故采用适配层薄包装。

---

## R7. Worktree 切换边界保护与审批返回后复核

- **Decision**:
  - **服务端工具审批后复核**（`src/server/tools/index.ts`）：在 `requestApproval` 收到 `'allowed-once'` 后、返回 `true` 之前，额外重新调用一次 `ctx.sandboxPolicy.resolve({ session: exec.agent.session })`，核对 `nextPolicy.mode !== 'read-only'` 且 `sameWorkspaceKey(nextPolicy.workspaceRoot, workspaceRoot)`；若权限已降级或工作目录已变更，分别抛出 `AtlasError('permission_denied', ...)` 或 `AtlasError('workspace_changed', ...)` 阻止写入。
  - **服务端 RPC 与客户端写入提示**（`src/server/map-service.ts`、`src/client/hooks/useLibraryCatalog.ts`、`src/client/reading-controller.ts`）：
    - `workspace_changed` 错误文案明确提示：“会话工作目录已变更，请刷新切换至当前工作目录”；
    - 确认客户端在手动刷新切换目录前会走既有未保存编辑保护（`guard` / `confirmDiscard`），确认切换后重置 `libraryWorkspace`、释放旧 `watch`/`watchLibrary` 订阅并按新目录重新拉取；
    - 确认 `reference-navigation.ts` / `reading-controller.ts` 跳转引用时校验 `sameWorkspaceKey(reference.workspaceKey, snapshot.workspaceKey)`，跨目录即使 `mapId` 相同也拒绝误定位并保留原文快照提示。
- **Rationale**:
  - 上游 `v0.2.2-rc.4/workspace-write-boundary-follows-root` 确认 `ctx.sandboxPolicy.resolve({ session }).workspaceRoot` 与 `workspaceFileScope.workspaceRoot` 跟随 Session 当前工作目录。
  - 在现有 `map-service.ts` `sameWorkspaceKey` 校验基础上，补上审批返回后的 5 行复核和清晰提示文案，即可低成本、零冗余状态机地完整覆盖 `FR-009a`、`FR-009b` 与 `SC-008`。
- **Alternatives considered**:
  - 自动监听工作目录变化强制切换导图库：已按用户 `Q3: A` 否决，避免在用户阅读/编辑中途打断上下文。

---

## R8. 自动化测试、契约测试与 E2E 环境核验

- **Decision**:
  - **本机前置**：在 `dev` 工作区执行依赖升级与测试前，本机 Node.js 需由 `v24.19.0` 升级至 `>=24.22.3`（或 `>=26.13.1`）。
  - **契约与 DOM 测试适配**：
    - `tests/integration/client-contract.test.ts`：适配 `window.__ModuleLoader__.load({ id, factory, meta })`（验证 `meta().stylesheets` 包含 3 张样式表且非空、不再通过 `document.head.append` 注入），补齐 `react-dom` external 解析，更新 `dsh.client.inject` 断言（含 `@deepseek-ai/dsh-client-ui-theme`、不含 `@deepseek-ai/dsh-client-store`），补充 `addReferences`/`canInsertReferences` 调用验证与版本边界矩阵断言（`SC-005`）。
    - `tests/integration/atlas-tools-internal.test.ts`：补充 `DshAtlasToolError instanceof HarnessError`、`error.code`/`error.message` 完整 JSON 字段保留、`AbortError` 原样透传，以及审批返回后权限/目录变化拦截的测试用例。
    - `tests/integration/dom.test.ts`：核对 React 19 + jsdom 下的挂载/刷新行为，同步更新引用插入 mock（适配 `addReferences`）与 `useTheme`/`useDocumentPortal` 注入测试。
  - **两层 E2E 脚本**（`scripts/e2e-env.mjs`）：保持与本机 `0.3.0-rc.2` Desktop 内置 CLI 对接，核对 `storages/workspace.json` 初始化格式与 `--profile web --no-open` 启动兼容（遵循仓库约定，仅在用户明确要求由 Agent 执行自动化验收时运行，日常构建交付说明未验证项）。
- **Rationale**:
  - 现有测试架构基于 `node --experimental-strip-types --test` 与 `jsdom`，无需引入新测试框架，保持最小改动原则。
