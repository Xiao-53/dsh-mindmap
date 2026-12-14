# Host & Client Integration Contracts (DSH 0.3.0-rc.2+)

**Feature**: `018-dsh-030-adaptation` | **Date**: 2026-12-14

本文档精确定义 `dsh-mindmap@0.5.x` 与 DSH `0.3.0-rc.2+` 之间需要调整或强约束的外部契约接口，供后续任务拆解、代码实现与 Codex 审阅核对。

---

## Contract 1: `package.json` 插件清单契约

```json
{
  "version": "0.5.0-preview.1",
  "engines": {
    "node": "^24.22.3 || >=26.13.1",
    "dsh": ">=0.3.0-rc.2 <0.4.0-0"
  },
  "dsh": {
    "bundle": {
      "patch": "./cordis.yml"
    },
    "client": {
      "platform": "web",
      "inject": [
        "@deepseek-ai/dsh-api-gateway",
        "@deepseek-ai/dsh-api-session-controller",
        "@deepseek-ai/dsh-api-workspace-files",
        "@deepseek-ai/dsh-client-ui-conversation",
        "@deepseek-ai/dsh-client-ui-input-trigger",
        "@deepseek-ai/dsh-client-ui-renderer",
        "@deepseek-ai/dsh-client-ui-session",
        "@deepseek-ai/dsh-client-ui-sidebar-right",
        "@deepseek-ai/dsh-client-ui-slots",
        "@deepseek-ai/dsh-client-ui-theme"
      ]
    }
  },
  "peerDependencies": {
    "@deepseek-ai/cordis": "~4.2.0",
    "@deepseek-ai/dsh-client-store": ">=0.3.0-rc.2 <0.4.0-0",
    "@deepseek-ai/dsh-error": ">=0.3.0-rc.2 <0.4.0-0",
    "@deepseek-ai/dsh-skill": ">=0.3.0-rc.2 <0.4.0-0",
    "@deepseek-ai/dsh-tools": ">=0.3.0-rc.2 <0.4.0-0",
    "@deepseek-ai/dsh-typert-protocol": ">=0.3.0-rc.2 <0.4.0-0",
    "react": "^19.3.1",
    "react-dom": "^19.3.1",
    "zod": "^4.0.0"
  }
}
```

- **版本校验不变量（SC-005）**：
  - `engines.dsh`（SemVer `includePrerelease: true`）：接受 `0.3.0-rc.2`、`0.3.0`、`0.3.1`；拒绝 `0.2.2`、`0.3.0-rc.1`、`0.4.0-0`、`0.4.0-rc.1`、`0.4.0`。
  - `engines.node`：接受 `24.22.3`、`26.13.1`；拒绝 `24.19.0`、`25.0.0`、`26.13.0`。
- **`devDependencies` 同步**：全部 `@deepseek-ai/dsh-*` 升级至 `0.3.0-rc.2`，新增 `@deepseek-ai/dsh-error`、`@deepseek-ai/dsh-client-ui-theme`、`@deepseek-ai/dsh-session-store`；`react`/`react-dom` 升级至 `^19.3.1`，`@types/react`/`@types/react-dom` 升级至 `~19.3`，`@deepseek-ai/cordis` 升级至 `~4.2.0`。

---

## Contract 2: 客户端构建产物与托管样式契约（`scripts/build.mjs` → `lib/client.js`）

1. **共享模块外置（`external`）**：
   - `external` 必须包含：`['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/cordis', '@deepseek-ai/dsh-client-store', 'zod']`。
   - 严禁将 `react` 或 `react-dom` 打入 `lib/client.js`；离线导出产物（`src/client/offline.tsx`）继续独立内联 React 19 / ReactDOM 19。
2. **`__ModuleLoader__.load` 产物包装与 `meta().stylesheets`**：
   - `lib/client.js` 必须采用以下标准闭包格式：
     ```js
     window.__ModuleLoader__.load({
       id: "<packageName>",
       factory: (require) => {
         var module = { exports: {} }; var exports = module.exports;
         /* ...bundled client code... */
         return module.exports;
       },
       meta: () => ({
         stylesheets: {
           "src/client/styles/atlas.css": { text: () => "<atlasCss>" },
           "src/client/styles/dark.css": { text: () => "<darkCss>" },
           "src/client/styles/katex-math.css": { text: () => "<mathCss>" }
         }
       })
     });
     ```
   - `src/client/index.tsx` 删除运行时手动 `document.head.append(style)` 逻辑，样式安装、热更新与卸载清理全权交由宿主 `DocumentStyles` 管理。

---

## Contract 3: 客户端 Slot、主题、浮层与引用插入契约

1. **客户端插件顶层 `inject`**（`src/client/index.tsx`）：
   - `['slots', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.workspaceFiles', 'inputTriggers', 'conversation', 'sessions', 'theme']`
2. **类型导入路径**：
   - `src/client/AtlasPane.tsx` 从 `@deepseek-ai/dsh-client-ui-slots/client` 导入 `PropsRuntime`、`PropsStore`；
   - `src/client/register-sidebar.tsx` 保持 `import type {} from '@deepseek-ai/dsh-client-ui-theme/client'` 以获得 `GlobalStandardProps.useTheme` 声明合并。
3. **主题消费契约**：
   - `AtlasPane` 通过 `const hostTheme = props.useTheme(s => s.active.colorScheme)` 订阅宿主明暗状态，传递给 `useAtlasTheme(false, hostTheme)`；
   - 宿主 `hostTheme` 变化时自动重置侧栏手动 `override`，恢复跟随宿主；离线模式忽略 `hostTheme`，沿用 `localStorage` + `prefers-color-scheme`。
4. **文档浮层契约（`useDocumentPortal`）**：
   - `AtlasPane` 将宿主注入的 `DocumentPortal = props.useDocumentPortal()` 透传至 `ReadingPane` → `NodeEditor` → `MarkdownNoteEditor`；
   - `MarkdownNoteEditor` 的正文右键菜单（`.note-position-menu`）挂载到 `<DocumentPortal>` 内，并包裹带 `.dsh-atlas-shell` 与 `data-atlas-theme={theme.theme}` 的容器（无 `DocumentPortal` 时如离线/单测则回退 `createPortal(..., document.body)`）。
5. **草稿引用插入契约（`SessionInput.addReferences`）**：
   - `register-sidebar.tsx` 在 `slots.register` `inject(sessionId)` 中暴露：
     ```ts
     addReference: (ref: ReferenceInsert) => {
       if (
         !binding ||
         sessions.binding(sessionId) !== binding ||
         ctx.sidebarRight.mounted.getSnapshot() !== sessionId
       ) return false
       const input = ctx.conversation.input.for(binding.ctx)
       if (!input.canInsertReferences()) return false
       return input.addReferences([ref])
     }
     ```
   - `insert-reference.ts` 与 `reading-controller.ts` 移除 `TokenSpan` / `captureInsertion()` / `draftRev` 依赖，点击“加入输入框”时直接校验会话存活并调用 `addReference(referenceInsert(snapshot))`；失败则保留 `pending` 并提示用户回原会话/原工作区手动重试。

---

## Contract 4: 服务端工具错误、取消透传与审批后复核契约

1. **结构化工具错误（`src/server/tools/index.ts`）**：
   - 定义 `class DshAtlasToolError extends HarnessError`（继承自 `@deepseek-ai/dsh-error` 的 `HarnessError`）：
     - `constructor(message: string, code: string, options?: ErrorOptions)` 调用 `super(message, code, options)`，并将 `this.name = 'AtlasToolError'`；
     - `execute` 捕获到 `AtlasToolError` 时，转为 `new DshAtlasToolError(err.message, err.code, { cause: err })` 抛出；
     - `execute` 捕获到 `AtlasError`（如 `createEnv` 失败）时，构造 `AtlasToolError` 得到完整规范 JSON `message` 后同样包装为 `DshAtlasToolError`；
     - **不变量（FR-007a）**：`error.message` 必须完整保留 JSON 负载中的 `status`、`message`、`diagnostics`、`draftDir`、`draftFile`、`notesDir`、`expectedFingerprint`、`affectedIds`、`removals`、`previewToken`。
2. **取消异常原样透传（FR-007b）**：
   - 定义判定 `isAbortError(error, signal)`：若 `signal.aborted && error === signal.reason` 或 `(error instanceof Error && error.name === 'AbortError')`（且非 `HarnessError`），**直接原样 `throw error`**，绝不包装为 `DshAtlasToolError`，交由 DSH `ToolExecutionPipeline` 统一记录为 `ABORTED`。
3. **审批返回后复核（FR-009a）**：
   - `requestApproval` 在 `ctx.approval.request(...)` 返回 `'allowed-once'` 后，重新执行：
     ```ts
     const latestPolicy = ctx.sandboxPolicy.resolve({ session: exec.agent!.session })
     if (latestPolicy.mode === 'read-only') {
       throw new AtlasError('permission_denied', '审批返回后当前会话已变为只读，已取消本次写入')
     }
     if (!sameWorkspaceKey(latestPolicy.workspaceRoot, workspaceRoot)) {
       throw new AtlasError('workspace_changed', '会话工作目录已变更，请刷新切换至当前工作目录')
     }
     ```
   - `MapService.request`（`src/server/map-service.ts`）中 `workspace_changed` 的提示文案同步明确包含“会话工作目录已变更，请刷新切换至当前工作目录”。
