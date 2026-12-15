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
  - 将 `src/client/` 下 19 处无参 `useRef<T>()` 全部改为 `useRef<T | undefined>(undefined)`。
  - 将 `src/client/AtlasPane.tsx` 中的 `@deepseek-ai/dsh-client-ui-slots` 导入统一为 `@deepseek-ai/dsh-client-ui-slots/client`。
- **Rationale**:
  - 实查 `src/client/components/MarkdownNoteEditor.tsx:2` 和 `src/client/components/NodeEditor.tsx:2` 均从 `react-dom` 导入 `createPortal`；此前 `scripts/build.mjs:76` 漏掉了 `react-dom`，导致 esbuild 把 `react-dom` 副本打进了 `lib/client.js`。
  - 上游 `packages/client/web/src/platform.ts` 中 `PLATFORM_MODULES` 明确提供 `'react'`、`'react/jsx-runtime'`、`'react-dom'`、`'react-dom/client'`，且 `react-19-client-runtime` 升级指南明确要求全部保持 external，避免 React 19 内部 dispatcher 冲突。
  - 全局扫描证实 `src/` 不存在 `findDOMNode`、`defaultProps`、`propTypes`、字符串 ref 或全局 `JSX.Element`，可定位 19 处无参 `useRef<T>()`，其余类型适配以升级后的类型检查为准。
- **Alternatives considered**:
  - 在客户端移除 `react-dom` 依赖：不可行，因为 CodeMirror 内部挂载体（`hosts`/`plots` DOM 节点）仍需 `createPortal` 渲染内嵌原生 SVG 图块组件。

---

## R3. 宿主原生主题同步（`props.useTheme`）

- **Decision**:
  - 在 `package.json` 的 `dsh.client.inject` 添加 `@deepseek-ai/dsh-client-ui-theme`，并在 `src/client/index.tsx` 的顶层 `inject` 列表添加 `'theme'`。
  - 在 `src/client/AtlasPane.tsx` 中通过 `props.useTheme(s => s.active.colorScheme)` 订阅宿主解析后的明暗色系（`'light' | 'dark'`），传入重构后的 `useAtlasTheme(offline, hostTheme)`。
  - `AtlasPane` 和 `ReadingPane` 当前各自调用一次 `useAtlasTheme`。在线共用宿主主题和临时覆盖，宿主明暗变化清除覆盖。离线入口直接渲染 `ReadingPane`，保留独立的 `localStorage` 和系统偏好。在线单测提供宿主主题替身。
- **Rationale**:
  - 上游 `packages/client/ui-theme/src/client/index.ts` 证实：`ui-theme` 在提供 `theme` 服务前向所有 Slot scope 发布全局标准 prop `useTheme: SnapshotSelectorHook<ThemeSnapshot>`，且文档明确要求分支判断只读 `active.colorScheme`（不读 `preference` 或主题 `id`），并要求读取它的插件 `inject` `'theme'`。
  - 在线主题同步不再依赖对宿主私有 DOM 属性的监听。
- **Alternatives considered**:
  - 继续仅依赖 `document.body[data-ds-dark-theme]`：虽在非隔离模式暂未失效，但与 `FR-008a` 和上游 `theme-standard-prop` 指南不符，且在脚本隔离下不可靠。

---

## R4. 宿主托管样式（`meta().stylesheets`）与浮层隔离边界

- **Decision**:
  - 将 `atlas.css`、`dark.css` 和内嵌 WOFF2 字体的 `mathCss` 从 `src/client/index.tsx` 的手动 `document.head.append(style)` 迁移至 `scripts/build.mjs` 输出的 `window.__ModuleLoader__.load({ id, factory, meta })` 中的 `meta: () => ({ stylesheets: { ... } })`。
  - 拆分为 3 个独立键注册到 `stylesheets`：`src/client/styles/atlas.css`、`src/client/styles/dark.css`、`src/client/styles/katex-math.css`，便于宿主 `DocumentStyles` 按路径标记 `<style data-plugin="@xiao-53/dsh-mindmap" data-path="...">` 并在异常时隔离单张表。
  - **不强行迁移正文菜单至 `useDocumentPortal`**：实查全仓 `src/client/` 不存在任何 `createPortal(..., document.body)` 挂载——正文菜单（`MarkdownNoteEditor.tsx:653`）挂在 `menu.panel`（`.inspector` 内），节点右键菜单（`NodeMenu.tsx`）在 `.content-area` 内，CodeMirror 内部挂载的图块（`MarkdownNoteEditor.tsx:628`、`NodeEditor.tsx:138`）在编辑器宿主元素内，全部位于 `.dsh-atlas` / `[data-plugin="..."]` 子树内部。保持既有挂载即可在样式隔离下自然匹配本包样式，无需引入跨层透传、双套定位坐标、`.dsh-atlas` 套壳或重写 `.inspector:has(.note-position-menu)` 逻辑；仅后续新增必须挂载至 `document.body` 的文档级浮层时再接入 `useDocumentPortal`。
- **Rationale**:
  - 上游 `packages/client/ui-renderer/src/client/styles/document-styles.ts` 与 `packages/util/package-manifest/src/client-module.ts` 证实：`DocumentStyles` 同步读取 `record.meta().stylesheets[path].text({ asset })` 并自动随模块卸载/HMR 回收 `<style>` 节点；当 `record.isolation.style` 为真时调用 `scopeStylesheet()` 包进 `@scope ([data-plugin="..."]) to ([data-plugin]:not([data-plugin="..."]))`。
  - 上游 `packages/client/ui-renderer/src/client/document-portal.tsx` 的适用场景是“脱离原 `[data-plugin]` DOM 树挂载到 `document.body` 的浮层”；留在 `[data-plugin]` 内部的菜单本身已处于样式作用域中。
  - **已知浏览器规范边界（需在验证阶段实测记录）**：`src/client/styles/` 无 `@import`/`@namespace`（能通过 `style-scope.ts` 校验），但 `katex-math.css` 包含 `@font-face`、`atlas.css` 包含 `@keyframes`。在 Chromium 启用 `style` 隔离（`@scope`）时，需在真机中实测验证 `@font-face` 与 `@keyframes` 是否正常生效；若浏览器限制 `@scope` 内的 `@font-face`，须在验收记录中如实标注并在未隔离默认模式下确认 100% 正常。
- **Alternatives considered**:
  - 继续在 `apply()` 中手动 `document.head.append(style)`：无法被宿主 `DocumentStyles` 感知，且开启 `style` 隔离时不受宿主管理，不符合 `FR-008b`。
  - 将已在 `.inspector` 内的正文菜单强行迁出至 `DocumentPortal`：已否决。迁移会破坏现有面板坐标计算与 `.inspector:has(.note-position-menu)` 选文浮窗隐藏规则，需要额外维护双套定位与样式壳，无实际收益。

---

## R5. 新版无草稿竞态的引用插入（`SessionInput.addReferences`）

- **Decision**:
  - 在 `src/client/register-sidebar.tsx` 的 `slots.register` `inject` 中，将向 `AtlasPane` 暴露的引用插入能力改为基于 `SessionInput.addReferences` + `canInsertReferences`：
    - 校验侧栏仍挂载原会话、绑定未变，且 `sameWorkspaceKey(snapshot.workspaceKey, sessionDirectory(sessions, sessionId))` 成立。首次和重试共用这一步。
    - 调用 `const input = ctx.conversation.input.for(binding.ctx)`；
    - 先检查 `input.canInsertReferences()`，再调用 `input.addReferences([ref])`。
  - 相应简化 `src/client/insert-reference.ts`、`src/client/reading-controller.ts`、`src/client/hooks/useReadingController.ts` 与 `src/client/AtlasPane.tsx`：移除对 `inputActions.captureInsertion()` 和 `TokenSpan`/`draftRev` 的依赖；待重试状态 `PendingInsertion` 仅保留 `{ snapshot, sessionId }`（目录已在 `snapshot.workspaceKey` 中），失败时保留并提示用户回到原会话和原工作区后手动重试。
- **Rationale**:
  - 实查上游 `packages/client/ui-conversation/src/client/input/facade.ts` 与 `editor/runtime.ts` 源码确认：
    - `SessionInput.addReferences(references: readonly ReferenceInsert[]): boolean` 先检查 `canInsertReferences()`（涵盖 disposed、提交冻结期、已删除或不可续跑子智能体、composer block 锁定），再调用 `draftEditor.insertFileReferences(references)`；
    - `insertFileReferences` 对任意 `ReferenceInsert`（**不限制 `source`，完全支持 `source: 'dsh-mindmap'`**）执行：`at = projection.selection?.end ?? projection.detectText.length`，在 `{ start: at, end: at }` 插入引用芯片并自动补空格、保留原选中文本、使用 `PASTE_TAG` 形成单步可撤销编辑，且不依赖任何过期的 `draftRev`。
  - `canInsertReferences()` 仅判断输入能力。`@deepseek-ai/dsh-api-session-controller/client/directories` 提供纯函数 `sessionDirectory`，优先读取当前会话 `workingDirectory` 投影，再回退列表。读取发生在用户操作时，避免以原项目目录或旧快照替代实时目录。
- **Alternatives considered**:
  - 保留旧版 `insertReference(ref, span)`：存在 `draftRev` 过期导致草稿刚被编辑后插入失败的竞态问题，且需要从 `inputActions.captureInsertion` 提前抓取 span，已不如 `addReferences` 稳健。

---

## R6. 工具失败、审批与取消

- DSH `dsh-tools/src/pipeline.ts` 的 `errorInfo` 用 `instanceof HarnessError` 读取错误名和代码，失败内容保留原消息。`isUnclassifiedCancellation` 排除已有结构化错误。只有调用已取消且抛出信号原因或普通 `AbortError` 时才按取消分类。`dsh-error` 作为共享依赖，仅在 DSH 适配层导入。
- `dsh-user-approval/src/index.ts` 的 `decide` 在信号中止时可以返回 `cancelled`。现有 `outcome === 'allowed-once'` 会把取消和审批拒绝都归为 `false`，因此 `tools/index.ts` 在审批返回后立即 `exec.signal.throwIfAborted()` 透传取消；无信号时的非允许结果在 `tools/index.ts` 内收口处理，不强行改动 `AtlasToolEnv.requestApproval` 返回枚举。
- `src/server/tools/engine.ts` 的 `execute`、创建与修改的草稿异常处理均会包装异常；`transaction.ts` 在 `verify()` 抛取消并安全回滚后会抛出 `CommitError('failed_rolled_back')`，目前没有保留原始 `cause`。按[契约 4.2](./contracts/host-client-contracts.md)在包装前保留真实取消，并让 `CommitError` 保留可选 `cause` 以便工具层在安全回滚后还原取消；恢复失败和已提交结果仍按事务记录处理。
- `map-repository.ts` 的 `commitToolTransaction` 保持既有的 `unabortableStorage` 边界，**不在文件写入循环之间或标记提交前人为插取消点**，避免切碎几毫秒本地落盘而扩大回滚失败面。取消检查集中在事务前（出队、占位前与既有 `verifyCreate`/`verifyApply`），保持 `src/mcp/` 与工具引擎无 DSH 运行时依赖。

## R7. 工作树切换、导航与写入时点

- **工具队列**。`tools/index.ts` 在 `serializeMap` 前取策略，`engine.ts` 的普通创建和修改可直接写草稿，无需审批。仅审批返回后检查会漏掉排队期间的目录或权限变化。沿用现有队列，通过 `AtlasToolEnv` 传入 DSH 复核回调，收口在两个确定性等待后节点复核：**出队进入写操作时**与**审批返回后**（必要时在 `verifyCreate`/`verifyApply` 顺带复核），不在几毫秒本地准备步骤间重复铺点。
- **侧栏写入**。`map-service.ts` 已在队列内获取当前会话策略，保留原检查并统一目录变化提示。上游 `dsh-api-workspace-files` 对活跃会话用 `sandboxPolicy.resolve({ session }).workspaceRoot` 构造文件作用域。
- **手动刷新**。`ReadingController.refresh` 目前并发加载旧图和新列表，`load` 带旧工作区键。`useLibraryCatalog` 切库时仅清理历史，监听依赖缺少工作区键。需在跨目录刷新前接入 `guard`，允许切换后释放旧上下文并重订阅。聚焦和文件变化不得抢先切库。
- **工具结果**。`open-completed-map.ts` 原先仅记录工具名，结果按 `operationId` 去重。工作树切换不会必然改变会话绑定。将实时调用目录与 `callId` 一同暂存，在结果到达和用户查看时重新比对。保留现有历史回放过滤及未保存保护。
- **引用**。继续通过 `expectedWorkspaceKey` 限定读取。手动插入、重试和回跳用 R5 的实时目录核对原始来源，避免跨目录同 ID 误定位。

## R8. 验证依据

- `tests/integration/reference.test.ts` 仍断言 `span.draftRev`。与客户端契约和 DOM 测试一并改为验证最新输入、失败保留和手动重试。
- `atlas-tools-internal.test.ts` 的工具调用辅助函数目前按 `instanceof AtlasToolError` 解码。改为检查适配后的宿主错误身份、原始消息和实际写入结果。侧栏 RPC 的队列与权限检查由 `host-contract.test.ts` 覆盖。
- 使用现有 Node.js 测试运行器、jsdom 与 `scripts/e2e-env.mjs`。核对隔离工作区初始化、`--profile web --no-open` 与目标运行时。测试和真机清单见 [quickstart.md](./quickstart.md)，本阶段未执行。
