# Tasks: DSH 0.3.0-rc.2+ 宿主适配与运行时升级

**Input**: Design documents from `/specs/018-dsh-030-adaptation/`

**Prerequisites**: `plan.md` (required), `spec.md` (required for user stories), `research.md`, `data-model.md`, `contracts/host-client-contracts.md`, `quickstart.md`

**Tests**: 本功能规范的 `FR-011` 与 `SC-004`、`SC-005` 明确要求同步更新自动化契约测试与集成测试；按仓库约定，任务中先完成测试代码适配，实际运行自动化测试与隔离 E2E 须由用户明确要求后再执行。

**Organization**: 任务按 `spec.md` 中的用户故事优先级（US1 → US2 → US3 → US4）组织，确保每个故事可独立实现与验证，并严格遵循 `plan.md` 剪枝后的最小实现边界。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 可并行执行（涉及不同文件，无未完成的前置依赖）
- **[Story]**: 仅用于用户故事阶段的任务标记（`[US1]`、`[US2]`、`[US3]`、`[US4]`）
- 每条任务均包含精确文件路径与关键契约约束

## Path Conventions

- 仓库为单包 TypeScript + React 工程，代码位于 `src/client/`、`src/server/`、`src/shared/`，构建与验证脚本位于 `scripts/`，集成测试位于 `tests/integration/`（均在 `dev` 工作区执行）。

---

## Phase 1: Setup（依赖清单与运行环境对齐）

**Purpose**: 将插件版本号、宿主版本范围、Node.js 运行时约束、共享 peer 依赖与客户端动态插件依赖清单升级至 DSH `0.3.0-rc.2+` 契约。

- [ ] T001 更新 `package.json` 插件清单（Contract 1）：`version` 升至 `"0.5.0-preview.1"`；`engines.node` 设为 `"^24.22.3 || >=26.13.1"`；`engines.dsh` 设为 `">=0.3.0-rc.2 <0.4.0-0"`；`peerDependencies` 对齐 `@deepseek-ai/cordis: "~4.2.0"`、`@deepseek-ai/dsh-client-store` / `@deepseek-ai/dsh-error`（新增）/ `@deepseek-ai/dsh-skill` / `@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-typert-protocol` 均为 `">=0.3.0-rc.2 <0.4.0-0"`、`react: "^19.3.1"`、`react-dom: "^19.3.1"`（新增）、`zod: "^4.0.0"`；`devDependencies` 中全部 `@deepseek-ai/dsh-*` 升至 `"0.3.0-rc.2"` 并新增 `@deepseek-ai/dsh-error`、`@deepseek-ai/dsh-client-ui-theme`、`@deepseek-ai/dsh-session-store`，`react`/`react-dom` 升至 `"^19.3.1"`，`@types/react`/`@types/react-dom` 升至 `"~19.3"`，`@deepseek-ai/cordis` 升至 `"~4.2.0"`；`dsh.client.inject` 移除 `@deepseek-ai/dsh-client-store` 并新增 `@deepseek-ai/dsh-client-ui-theme`
- [ ] T002 在满足 `^24.22.3 || >=26.13.1` 的 Node.js 环境中执行 `npm.cmd install` 同步更新 `package-lock.json`（确认根节点与 `packages[""].version` 同步为 `"0.5.0-preview.1"` 且无 peer 依赖冲突）

---

## Phase 2: Foundational（客户端共享运行时外置与宿主托管样式）

**Purpose**: 修复 `react-dom` 内联冲突并将客户端 CSS 迁移至宿主 `DocumentStyles` 托管，为所有用户故事提供稳定的构建与挂载基础。

**⚠️ CRITICAL**: 所有用户故事实施前必须完成本阶段。

- [ ] T003 更新 `scripts/build.mjs` 客户端构建配置（Contract 2）：将在线入口 `external` 扩充为 `['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis', '@deepseek-ai/dsh-client-store', 'zod']`；将 `lib/client.js` 尾部包装改为 `window.__ModuleLoader__.load({ id, factory, meta })`，通过 `meta: () => ({ stylesheets: { 'src/client/styles/atlas.css', 'src/client/styles/dark.css', 'src/client/styles/katex-math.css' } })` 导出三张托管样式表；保持 `src/client/offline.tsx` 独立浏览器 IIFE（内联 React 19 + ReactDOM 19 与离线样式）不变
- [ ] T004 更新 `src/client/index.tsx`（Contract 2 & 3.1）：删除运行时手动 `document.head.append(style)` 及 `atlas.css`/`dark.css`/`__NOTE_MATH_CSS__` 内联样式导入；将顶层 `inject` 数组更新为 `['slots', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.workspaceFiles', 'inputTriggers', 'conversation', 'sessions', 'theme']`

**Checkpoint**: 依赖升级、React 19 共享运行时外置与宿主托管样式契约已就绪，各用户故事可按依赖推进。

---

## Phase 3: User Story 1 - 在 DSH 0.3.0-rc.2+ 中正常安装、激活并使用完整导图工作台 (Priority: P1) 🎯 MVP

**Goal**: 完成 React 19 类型与运行时对齐、Slot 客户端导入对齐，确认全仓现有浮层均在 `[data-plugin]` 样式作用域内且插件启停/卸载无残留，恢复 DSH `0.3.0-rc.2+` 右侧边栏完整导图工作台。

**Independent Test**: 在干净的 DSH `0.3.0-rc.2` 实例中加载本插件，核对导图库加载既有 `dsh-knowledge-maps/`、分组拖拽排序、0.5 秒子图下钻/返回、公式与原生图表渲染、Markdown 实时编辑、正文/节点右键菜单及停用/重载无重复入口或控制台异常。

### Implementation for User Story 1

- [ ] T005 [P] [US1] 修正 React 19 无参 `useRef<T>()` 为 `useRef<T | undefined>(undefined)`，覆盖 `src/client/components/InlineMarkdownField.tsx`、`src/client/components/MapLibrary.tsx` 与 `src/client/components/MapViewport.tsx`
- [ ] T006 [P] [US1] 修正 React 19 无参 `useRef<T>()` 为 `useRef<T | undefined>(undefined)`，覆盖 `src/client/components/MarkdownNoteEditor.tsx`、`src/client/components/NodeCard.tsx` 与 `src/client/components/NoteInspector.tsx`（按 Contract 3.4 确认并保留正文菜单 `menu.panel` 与内嵌图块既有挂载不变，不迁入 `DocumentPortal`）
- [ ] T007 [P] [US1] 修正 `src/client/hooks/useLibraryCatalog.ts` 中的无参 `useRef<T>()`（`refreshing`、`libraryWorkspace`）为 `useRef<T | undefined>(undefined)` 并对齐 React 19 类型
- [ ] T008 [US1] 更新 `src/client/AtlasPane.tsx`（Contract 3.2）：将 `@deepseek-ai/dsh-client-ui-slots` 导入统一为 `@deepseek-ai/dsh-client-ui-slots/client`（`PropsRuntime`、`PropsStore`），并修正组件内 3 处无参 `useRef<T>()`（`inspectorCloseTimer`、`inspectorFrameA`、`inspectorFrameB`）
- [ ] T009 [P] [US1] 核对 `src/index.ts` 与 `src/server/prompts/register.ts` 在 Cordis `~4.2.0` 与 DSH `0.3.0-rc.2+` 下的插件注册、停用清理及 `/mindmap` 内置技能发现行为，必要时做最小兼容修正

### Tests for User Story 1

- [ ] T010 [P] [US1] 更新 `tests/integration/client-contract.test.ts` 与 `tests/integration/dom.test.ts`：覆盖 `lib/client.js` 在线入口外置 `react`/`react-dom`（排除 `__OFFLINE_VIEWER__` 字符串干扰）、`meta().stylesheets` 三个精确路径键、`dsh.client.inject` 清单以及 React 19 侧栏基础挂载与卸载释放

**Checkpoint**: User Story 1（MVP）完成后，插件可在 DSH `0.3.0-rc.2+` 正常构建、加载并渲染完整导图工作台。

---

## Phase 4: User Story 2 - 与 DSH 0.3.0-rc.2+ 对话引用闭环、技能与工具链无缝协同 (Priority: P1)

**Goal**: 将侧栏引用插入迁移至无草稿版本竞态的 `SessionInput.addReferences`，补齐工具结果自动导航的工作区身份核对，并在 Host 工具边界实现 `HarnessError` 结构化错误适配、取消原样透传与安全回滚后的取消原因还原。

**Independent Test**: 在含文本/引用/附件的草稿中分别插入节点、选文、图块与正文位置四类引用并验证光标位置、单步撤销、失败保留重试及点击回跳；验证实时工具成功结果的自动导航/防打扰保护、业务校验失败后的诊断与草稿复用、两步删除确认及审批/执行前取消的宿主分类与磁盘一致性。

### Implementation for User Story 2

- [ ] T011 [P] [US2] 简化 `src/client/insert-reference.ts`（Contract 3.5）：移除 `TokenSpan` 与 `draftRev` 依赖，将 `PendingInsertion` 收敛为 `{ snapshot, sessionId }`，`insertPending` 改为调用 `(ref: ReferenceInsert, workspaceKey: string) => boolean` 并在拒绝或会话/目录不符时保留原文快照与可读提示
- [ ] T012 [P] [US2] 更新 `src/client/register-sidebar.tsx`（Contract 3.2 & 3.5）：增加 `import type {} from '@deepseek-ai/dsh-client-ui-theme/client'` 与 `@deepseek-ai/dsh-api-session-controller/client/directories` 的 `sessionDirectory`；将 `insertReference` 替换为 `addReference(ref, workspaceKey)`，执行绑定未变 + `sidebarRight.mounted.getSnapshot() === sessionId` + `sameWorkspaceKey(workspaceKey, sessionDirectory(sessions, sessionId))` + `input.canInsertReferences() && input.addReferences([ref])` 校验；扩展 `AtlasNavigation` 增加 `workspaceKey?: string`
- [ ] T013 [US2] 更新 `src/client/open-completed-map.ts`（Contract 3.6）：在实时 `tool/call` 按 `callId` 记录 `{ name, sessionId, workspaceKey }`（来自 `sessionDirectory`）；收到实时 `tool/result` 时比对当前绑定、来源目录与实时目录，禁止历史回放补造来源；仅 `atlas_create`/`atlas_apply` 首次实时成功按 `(workspaceKey, operationId)` 去重并携 `workspaceKey` 触发 `openTab`；当前工作区 `atlas_cleanup_create` 成功仅通知对应目录的 `onCompletedMapChange(workspaceKey)`
- [ ] T014 [US2] 更新 `src/client/reading-controller.ts`、`src/client/hooks/useReadingController.ts`、`src/client/hooks/useLibraryCatalog.ts` 与 `src/client/AtlasPane.tsx`（Contract 3.5 & 3.6，依赖 T007、T008、T011、T012、T013）：移除 `inputActions.captureInsertion()` 与 `TokenSpan` 传递，接入 `addReference` 首次插入与手动重试；让 `pendingAutoOpen` 携带 `{ mapId, workspaceKey }`，在自动打开、点击“查看更新”及历史引用回跳时核对实时目录与未保存编辑保护 `guard()`，来源不符或失效时保留快照且不按同 ID 跨目录误定位；同步补齐停留在图库页（`ReadingController` 尚未挂载）时 `useLibraryCatalog` 收到导航参数的前置目录校验，避免跨目录直接 `open(params.mapId)` 切离原图库
- [ ] T015 [P] [US2] 更新 `src/server/transaction.ts`（Contract 4.2）：为 `CommitError` 增加可选 `cause?: unknown` 属性，在 `commit()` 确认安全回滚后抛出 `failed_rolled_back` 时保留原始异常为 `cause`（保持既有 `unabortableStorage` 写入循环与侧栏 `failed_rolled_back` 契约不变，不在文件写入循环或标记提交前插取消点）
- [ ] T016 [US2] 更新 `src/server/tools/engine.ts`（Contract 4.2，依赖 T015）：在 `serializeMap` 出队、占位前与既有 `verifyCreate`/`verifyApply` 检查 `signal.throwIfAborted()`；在 `execute`、创建与修改草稿 `catch` 包装前识别并原样透传真实取消（仅当 `signal.aborted` 且异常是原 `signal.reason`、普通 `AbortError` 或确认安全回滚后的 `CommitError.cause` 为取消时透传，绝不改写已有结构化业务失败）；保持 `src/mcp/` 与工具引擎无 DSH 运行时依赖
- [ ] T017 [US2] 更新 `src/server/tools/index.ts`（Contract 4.1 & 4.2，依赖 T016）：使用统一 `try/catch` 包裹 `createEnv` 与 `await engine.execute(...)`，在 DSH 边界定义 `DshAtlasToolError extends HarnessError`（`@deepseek-ai/dsh-error`），保留 `name = 'AtlasToolError'`、原 `code`、原 JSON `message`（完整保留 `status`、`message`、`diagnostics`、`draftDir`、`draftFile`、`notesDir`、`expectedFingerprint`、`affectedIds`、`removals`、`previewToken`）与 `cause`；在 `requestApproval` 等待 `ctx.approval.request` 返回后立即调用 `exec.signal.throwIfAborted()` 透传取消，无信号时的非允许结果（`rejected`/`cancelled`/`unavailable`）在边界内收口处理

### Tests for User Story 2

- [ ] T018 [US2] 更新 `tests/integration/reference.test.ts` 与 `tests/integration/dom.test.ts`（依赖 T010、T014，因与 T010 共改 `dom.test.ts` 须串行）：移除 `span.draftRev` 断言，覆盖四类引用插入、工作目录不符保留快照、回到原上下文手动重试、自动导航防打扰（编辑/拖拽/核对引用/待核实保存）、停留在图库页收到跨目录导航拦截及历史引用不跨目录同 ID 误定位
- [ ] T019 [P] [US2] 更新 `tests/integration/atlas-tools-internal.test.ts`（依赖 T017）：将工具失败断言适配为 `DshAtlasToolError`（`instanceof HarnessError`、稳定错误码与智能体可读诊断/草稿/删除确认字段）；覆盖有中止信号时的审批与执行前取消原样透传、无中止信号时审批返回 `rejected`/`cancelled`/`unavailable` 均不提交且拒绝与取消提示可区分、`verify()` 取消经安全回滚还原取消，以及已提交后凭显式复用同一 `operationId` 核实回执（明确省略 `operationId` 时保持新建不同地图契约）

**Checkpoint**: User Story 2 完成后，客户端引用闭环、自动导航保护与服务端工具错误/取消链路全部可独立验证。

---

## Phase 5: User Story 3 - 主题外观协同、隔离就绪与工作目录边界保护 (Priority: P2)

**Goal**: 接入宿主原生主题同步（`props.useTheme`）并合并在线图库/阅读页主题源，实现 Worktree 切换后的手动刷新切库保护与旧监听释放，并补齐工具出队/审批后与侧栏的写入工作区/权限复核。

**Independent Test**: (1) 在 DSH `0.3.0-rc.2` 普通与样式隔离模式下切换浅色、深色、跟随系统及侧栏临时手动切换，核对图库、画布、正文区、公式与原生图表同步表现；(2) 准备含同 ID 地图的 A/B 两个工作区，验证进入/退出 worktree 时旧视图保留、写入拒绝与精确提示、手动刷新 `guard()` 取消与确认切库、旧监听释放，以及排队/审批期间切目录或降级只读被拦截。

### Implementation for User Story 3

- [ ] T020 [P] [US3] 重构 `src/client/theme.ts`（Contract 3.3）：更新 `useAtlasTheme(offline, hostTheme)` 接收宿主解析后的 `'light' | 'dark'`（仅消费 `active.colorScheme`），在 `hostTheme` 变化时自动清除内存临时 `override` 恢复同步；移除在线模式对 `document.body[data-ds-dark-theme]` 的 `MutationObserver` 依赖，保留离线模式 `override` → `localStorage['dsh-mindmap-offline-theme']` → `prefers-color-scheme` 优先级链
- [ ] T021 [US3] 更新 `src/client/AtlasPane.tsx`（Contract 3.3，依赖 T014、T020，因与 T014 共改 `AtlasPane.tsx` 须串行）：在线 `AtlasPane` 通过 `props.useTheme(s => s.active.colorScheme)` 驱动单一 `useAtlasTheme(false, hostTheme)`，并通过属性/上下文向图库与 `ReadingPane` 共享主题值及切换动作；离线 `ReadingPane` 保留独立主题提供者，确保在线与离线分支的 React Hook 调用顺序固定
- [ ] T022 [US3] 实现跨目录手动刷新切库与旧监听释放，更新 `src/client/hooks/useLibraryCatalog.ts` 与 `src/client/reading-controller.ts`（Contract 3.7，依赖 T014）：将 `listing.library?.workspaceKey` 纳入 `useLibraryCatalog` 的 `libraryDependencies` 以防止 A/B 两库同 ID 列表时沿用旧监听；禁止后台聚焦、文件变化与工具结果抢先切库；改造 `ReadingController.refresh` 区分同目录刷新与跨目录切库，跨目录前经 `guard()` 保护未保存编辑（取消则留在原图），允许离开后解除旧图与旧库监听、分离旧编辑上下文、清空旧页历史与待导航目标，再加载当前工作目录导图库并恢复监听
- [ ] T023 [P] [US3] 更新 `src/server/map-service.ts` 与 `src/server/map-repository.ts`（Contract 4.3）：核对并保留 `MapService.request` 的 `expectedWorkspaceKey` 校验与 `serializeMap` 队列内重取会话和解析 `sandboxPolicy` 的检查（覆盖自动保存、旧格式升级、清理与恢复，只读禁止落盘升级），将两处 `workspace_changed` 错误文案统一为 `"会话工作目录已变更，请刷新切换至当前工作目录"`；在 `map-repository.ts` 的 `purgeMaps` 首次进入 `__library__` 队列写 `purgingMapIds` 前接入可选策略复核回调，防止等待库队列期间切目录或降级只读后误写（已开始的后续清理步骤保持原目录与既有恢复机制）
- [ ] T024 [US3] 补齐工具写入策略与删除令牌有效期复核，更新 `src/server/tools/index.ts` 与 `src/server/tools/engine.ts`（Contract 4.1 & 4.3，依赖 T016、T017）：`createEnv` 固定来源会话与 `workspaceRoot` 并向 `AtlasToolEnv` 提供可选的实时策略复核回调（调用 `ctx.sandboxPolicy.resolve({ session })` 以 `sameWorkspaceKey` 校验目录且拒绝 `mode === 'read-only'`，目录不符统一提示 `"会话工作目录已变更，请刷新切换至当前工作目录"`）；`engine.ts` 在 `atlas_create`、`atlas_apply`、`atlas_cleanup_create` 的两处确定性等待后节点——`serializeMap` 出队进入写操作时与 `requestApproval` 返回后（删除确认同时复核 `Date.now() - preview.createdAt <= PREVIEW_TTL_MS`，过期则重新确认而不置 `preview.approved`；既有 `verifyCreate`/`verifyApply` 可按需复用）执行复核，不破坏已进入落盘的事务目录上下文

### Tests for User Story 3

- [ ] T025 [US3] 更新 `tests/integration/dom.test.ts`、`tests/integration/host-contract.test.ts` 与 `tests/integration/atlas-tools-internal.test.ts`（依赖 T018、T019、T021–T024，因共享测试文件须串行收口）：覆盖 `props.useTheme` 明暗同步与临时覆盖复位、停留在图库页收到跨目录导航保护、A → B → A 工作树切换时手动刷新 `guard()` 取消与确认切库、同 ID 列表重建监听、`purgeMaps` 首次进入库队列前切目录/只读拦截、排队期间与审批返回后切换工作目录或降级只读拦截、审批等待期间删除令牌过期拦截以及统一 `workspace_changed` 提示语

**Checkpoint**: User Story 3 完成后，宿主主题同步与 Worktree 工作目录边界保护均可独立验证。

---

## Phase 6: User Story 4 - 清晰的宿主版本边界与独立离线 HTML 导出体验一致 (Priority: P2)

**Goal**: 固化 `engines.dsh` 与 `engines.node` 上下限版本矩阵契约，并验证独立离线 HTML 导出在 React 19 与托管样式改造后保持零外部请求、零隐私泄露与完整离线交互。

**Independent Test**: 按 `SC-005` 核验宿主与 Node.js 版本范围矩阵；按 `SC-006` 导出含多层子图、公式、原生图表与本地图片的独立离线 HTML，在断网桌面浏览器中检查 2 秒首屏、子图过渡、搜索、媒体展示、独立明暗主题与隐私隔离。

### Implementation & Verification Coverage for User Story 4

- [ ] T026 [US4] 在 `tests/integration/client-contract.test.ts` 补齐 `SC-005` 版本边界矩阵测试（依赖 T010，因共享 `client-contract.test.ts` 与 T010/T027 串行）：无豁免时，以 SemVer `includePrerelease: true` 验证 `engines.dsh` 接受 `0.3.0-rc.2`、`0.3.0`、`0.3.1` 且拒绝 `0.2.2`、`0.3.0-rc.1`、`0.4.0-0`、`0.4.0-rc.1`、`0.4.0`；验证 `engines.node` 接受 `24.22.3`、`26.13.1` 且拒绝 `24.19.0`、`25.0.0`、`26.13.0`
- [ ] T027 [US4] 核对 `src/client/offline.tsx`、`src/client/export-html.ts` 并在 `tests/integration/client-contract.test.ts` 补齐离线导出断言（依赖 T026，与 T010/T026 串行）：确认 `__OFFLINE_VIEWER__` 独立打包 React 19、三份样式表与内嵌 WOFF2 字体，不引用 `useTheme` 或 DSH 宿主服务，且导出产物不含本机绝对路径、会话 ID、草稿或凭据

**Checkpoint**: User Story 4 完成后，版本边界契约与独立离线 HTML 导出契约全部验证闭环。

---

## Phase 7: Polish & Cross-Cutting Concerns（E2E 适配、文档同步与交付验证）

**Purpose**: 适配隔离 E2E 脚本、同步文档中的目标宿主版本与宪章待办，并完成静态类型/构建检查与验收交付记录准备。

- [ ] T028 [P] 核对并适配 `scripts/e2e-env.mjs`：对齐 DSH `0.3.0-rc.2+` 的 Node.js 运行时检测、临时 `DSH_HOME` / `e2e-workspace` 初始化、`--profile web --no-open` 启动及清理流程
- [ ] T029 [P] 同步目标宿主版本声明（区分 `0.5.x` 面向 DSH `>=0.3.0-rc.2 <0.4.0-0` 与 `0.4.x` 面向旧宿主），更新 `README.md`、`docs/dsh-development.md` 与 `AGENTS.md`，并按 `FR-012` 显式标注 `.specify/memory/constitution.md` 的目标宿主版本待用户确认后单独修订
- [ ] T030 在 `dev` 工作区执行 `npm.cmd run typecheck` 与 `npm.cmd run build`，核对 `lib/index.js`、`lib/typert.js`、`lib/client.js` 产物及外置/托管样式边界；按 `specs/018-dsh-030-adaptation/quickstart.md` 整理交付验证状态清单（自动化测试 `npm.cmd test`、`npm.cmd run verify:layer1`、隔离 E2E 与 `.tgz` 打包严格按仓库约定在用户明确授权后执行，未执行项与样式隔离 `@scope` 字体限制单列记录）

---

## Dependencies & Execution Order

### Phase Dependencies & Shared-File Serialization

- **Phase 1 (Setup, T001–T002)**: 无前置依赖，必须最先执行。
- **Phase 2 (Foundational, T003–T004)**: 依赖 Phase 1 完成；阻塞所有用户故事。
- **共享文件串行约束（防并行写冲突）**：
  - `src/client/AtlasPane.tsx`：`T008` → `T014` → `T021` 串行；
  - `src/client/hooks/useLibraryCatalog.ts`：`T007` → `T014` → `T022` 串行；
  - `src/client/reading-controller.ts`：`T014` → `T022` 串行；
  - `src/server/tools/engine.ts` & `index.ts`：`T015` → `T016` → `T017` → `T024` 串行；
  - `tests/integration/client-contract.test.ts`：`T010` → `T026` → `T027` 串行；
  - `tests/integration/dom.test.ts`：`T010` → `T018` → `T025` 串行；
  - `tests/integration/atlas-tools-internal.test.ts`：`T019` → `T025` 串行。
- **Phase 7 (Polish, T028–T030)**: T028–T029 可在 Phase 2 完成后随时并行；T030 作为最终汇合门禁，依赖 T001–T029 全部完成。

### User Story Dependencies

- **US1 (P1, MVP)**: 仅依赖 Setup + Foundational，独立可测。
- **US2 (P1)**: 客户端线在 `T007`/`T008` 后实施（共用 `AtlasPane.tsx`、`useLibraryCatalog.ts`）；服务端线完全独立于 US1。
- **US3 (P2)**: `theme.ts`（`T020`）与 `map-service.ts`/`map-repository.ts`（`T023`）独立于 US2；`T021` 承接 `T014`、`T022` 承接 `T014`、`T024` 承接 `T016`/`T017`。
- **US4 (P2)**: 源码核对独立，测试收敛至 `client-contract.test.ts` 串行链（`T010` → `T026` → `T027`）。

---

## Multi-Agent Parallel Execution Waves（主控审核 + GPT-6.3-Astra 并行开发）

以下波次按**同波零文件重叠**原则划分，可直接通过 Zeron `create_chats`（`harness: "codex"`, `model: "gpt-6.3-astra"`, `cwd: "C:\\Users\\Xiao\\mypython\\learn-dev"`, `sandbox: "workspace-write"`, `wake: "all"`）按波次并发派发，每波结束后由主控统一执行 `git diff` 审查、`npm.cmd run typecheck` 检查与本地 `git commit` 检查点：

```text
Wave 0（底座前置，主控直做或单子代理串行）:
  T001 -> T002 -> T003 -> T004
  [文件] package.json, package-lock.json, scripts/build.mjs, src/client/index.tsx

Wave 1（4 路 GPT-6.3-Astra 真并行，零文件重叠）:
  Worker A: T005 + T006
    [独占] src/client/components/{InlineMarkdownField,MapLibrary,MapViewport,MarkdownNoteEditor,NodeCard,NoteInspector}.tsx
  Worker B: T011 + T012 + T013 + T020
    [独占] src/client/{insert-reference.ts,register-sidebar.tsx,open-completed-map.ts,theme.ts}
  Worker C: T009 + T015 -> T016 -> T017 -> T024
    [独占] src/index.ts, src/server/prompts/register.ts, src/server/transaction.ts, src/server/tools/{engine.ts,index.ts}
  Worker D: T023 + T028 + T029
    [独占] src/server/{map-service.ts,map-repository.ts}, scripts/e2e-env.mjs, README.md, docs/dsh-development.md, AGENTS.md
  --> 主控 Wave 1 审核 + 局部类型检查 + dev 本地提交

Wave 2（2 路 GPT-6.3-Astra 并行，零文件重叠）:
  Worker E（客户端核心整合）: T007 -> T008 -> T014 -> T021 -> T022
    [独占] src/client/{AtlasPane.tsx,reading-controller.ts}, src/client/hooks/{useLibraryCatalog.ts,useReadingController.ts}
  Worker F（服务端测试与离线源码核对）: T019 -> T025(服务端部分) + T027(离线源码核对)
    [独占] tests/integration/{atlas-tools-internal.test.ts,host-contract.test.ts}, src/client/{offline.tsx,export-html.ts}
  --> 主控 Wave 2 审核 + npm.cmd run typecheck + npm.cmd run build + dev 本地提交

Wave 3（2 路 GPT-6.3-Astra 并行，客户端测试统一收敛，零文件重叠）:
  Worker G（契约与离线测试）: T010(client-contract部分) -> T026 -> T027(断言部分)
    [独占] tests/integration/client-contract.test.ts
  Worker H（引用与 DOM 测试）: T010(dom部分) -> T018 -> T025(dom部分)
    [独占] tests/integration/{reference.test.ts,dom.test.ts}
  --> 主控 Wave 3 审核 + 终审 T030（typecheck + build + 产物核对 + 验收记录整理）+ dev 本地提交
```

---

## Implementation Strategy

### MVP First（先跑通 User Story 1）

1. 完成 Phase 1（T001–T002）与 Phase 2（T003–T004）。
2. 完成 Phase 3（US1, T005–T010），确认 React 19、Slot 与托管样式在 DSH `0.3.0-rc.2` 侧栏正常加载。
3. 校验无阻断性基础编译问题后，继续增量交付。

### Incremental Delivery（在 `dev` 工作区一次收敛）

1. **增量 1（MVP）**: Phase 1 + Phase 2 + US1 → 侧栏工作台可安装、激活与渲染。
2. **增量 2（核心协同）**: US2 → 引用追加无竞态、自动导航防串库、工具错误与取消透传闭环。
3. **增量 3（主题与工作区边界）**: US3 → 宿主原生主题同步 + Worktree 切库保护 + 队列/审批策略复核。
4. **增量 4（版本边界与离线导出）**: US4 → 版本矩阵测试 + 离线 HTML 回归确认。
5. **收尾交付**: Phase 7（E2E 脚本适配、文档更新、静态 `typecheck` + `build`），待用户确认验收后再一次性将 `dev` 合并回 `main`。

---

## Notes

- 所有代码修改均在 `dev` 工作区进行，严禁在 `main` 分支直接实施。
- 本任务清单已落实审查裁剪：不迁正文菜单至 `DocumentPortal`、不在 `transaction.ts` 文件写入循环内强插取消点、工具策略复核收口为出队与审批后两处确定性节点、审批非允许结果在 `tools/index.ts` 内收口。
- 按仓库约定，日常改动完成后仅运行 `npm.cmd run typecheck` 与 `npm.cmd run build`；`npm.cmd test`、`npm.cmd run verify:layer1`、隔离 E2E 及 `npm.cmd run pack:plugin` 均在用户明确要求后执行，并在交付时单列未执行项。
