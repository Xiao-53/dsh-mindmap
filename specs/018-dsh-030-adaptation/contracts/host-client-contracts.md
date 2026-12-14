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
   - 只检查在线入口的依赖图是否外置 React 与 ReactDOM。`__OFFLINE_VIEWER__` 内是独立构建的离线脚本字符串，含自身的 React 19 / ReactDOM 19，不能用全文搜索判定重复运行时。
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
   - `src/client/register-sidebar.tsx` 增加 `import type {} from '@deepseek-ai/dsh-client-ui-theme/client'` 以获得 `GlobalStandardProps.useTheme` 声明合并。
3. **主题消费（FR-008a）**
   - 在线 `AtlasPane` 用 `props.useTheme(s => s.active.colorScheme)` 驱动 `useAtlasTheme(false, hostTheme)`。图库和 `ReadingPane` 共用该主题值及临时切换动作，移除在线阅读页独立读取宿主 DOM 的路径。宿主明暗变化清除临时覆盖。
   - 离线 `ReadingPane` 保留独立主题提供者，沿用本地设置和系统偏好。在线与离线分支保持 React Hook 调用顺序固定。
4. **正文菜单与文档浮层（FR-008b）**
   - 在线从 `props.useDocumentPortal()` 取得组件，经 `ReadingPane → NoteInspector → NodeEditor → MarkdownNoteEditor` 传递。只有正文菜单迁到文档层。编辑器内嵌的图块继续使用原宿主元素。
   - 文档层以 `clientX/clientY` 对应的视口坐标做固定定位，按可视边界限制菜单，停止扣减 `menu.panel` 的偏移和缩放。未提供浮层组件的独立测试保留原 `createPortal(menu, menu.panel)` 和面板坐标。
   - 在浮层内提供带 `data-atlas-theme` 的 `.dsh-atlas` 祖先，复用明暗变量与 `.dsh-atlas .note-position-menu` 选择器。专用容器用 `display: contents` 避免复制整页面板布局。原 `.inspector:has(.note-position-menu)` 无法跨文档挂载点匹配，按菜单开关控制选文浮窗显隐。保留滚动关闭、焦点和键盘操作。
5. **首次插入与重试（FR-006、FR-008c）**

   使用 `@deepseek-ai/dsh-api-session-controller/client/directories` 的 `sessionDirectory`，由客户端构建内联。将当前 `ISessions` 服务传给它。`register-sidebar.tsx` 的投影示意如下。

   ```ts
   addReference: (ref: ReferenceInsert, workspaceKey: string) => {
     if (!binding || sessions.binding(sessionId) !== binding ||
         ctx.sidebarRight.mounted.getSnapshot() !== sessionId ||
         !sameWorkspaceKey(workspaceKey, sessionDirectory(sessions, sessionId))) return false
     const input = ctx.conversation.input.for(binding.ctx)
     return input.canInsertReferences() && input.addReferences([ref])
   }
   ```

   `insertPending` 先核对原会话和存活状态，再用同一份 `snapshot` 生成引用并传入 `snapshot.workspaceKey`。失败保留 `{ snapshot, sessionId }`，提示原因，仅回到原上下文后手动重试。插入位置和单步撤销由宿主管理，删除 `TokenSpan`、`captureInsertion` 与 `draftRev` 依赖。

6. **结果导航与历史引用（FR-007c、FR-009b）**
   - `open-completed-map.ts` 在实时 `tool/call` 按 `callId` 记录工具名、会话和当时目录。收到 `tool/result` 时校验当前绑定、来源目录与实时目录。历史回放不得用当前目录补造来源。来源不明、跨目录、失败、取消、重复结果均不导航。
   - 仅 `atlas_create` / `atlas_apply` 的首次实时成功可打开目标，按工作区和 `operationId` 去重。当前工作区 `atlas_cleanup_create` 成功只刷新对应列表。查询和预览保持原画面。
   - 导航参数与“查看更新”均携带来源目录。侧栏仍在旧目录时保留画面，等待手动切库。目标与当前图相同只刷新，编辑、拖拽、核对引用或保存结果待核实时只提示。点击后重新核对目录并走 `guard`。
   - 点击历史引用也先保护编辑。用实时目录比对快照来源，读取时继续传 `expectedWorkspaceKey`。不匹配或来源失效时保留快照并说明，禁止按同 ID 打开其他目录地图。
7. **手动刷新（FR-009b）**
   - 同目录沿用原图刷新。检测到目录变化时，手动刷新先经 `guard`，取消则保留原画面和编辑。允许离开后解除旧图和旧库监听、分离旧编辑上下文、清空旧页历史与待导航目标，再加载当前目录导图库并恢复监听。
   - `useLibraryCatalog` 的监听依赖包含工作区身份，避免两库地图列表相同时沿用旧监听。后台聚焦、文件事件和工具结果不得代替用户确认切库。

---

## Contract 4: 工具错误、取消与工作区（FR-007a、FR-007b、FR-009a）

### 4.1 业务错误

- 在 `src/server/tools/index.ts` 中用同一个 `try/catch` 覆盖 `createEnv` 和 `return await engine.execute(...)`。只在 DSH 边界接入 `@deepseek-ai/dsh-error`。
- `AtlasError` 先按现有业务规则转成 `AtlasToolError`。以 `DshAtlasToolError extends HarnessError` 保留 `name = 'AtlasToolError'`、原 `code`、原 JSON `message` 和 `cause`。保留 `status`、`message`、`diagnostics` 以及业务生成的 `draftDir`、`draftFile`、`notesDir`、`expectedFingerprint`、`affectedIds`、`removals`、`previewToken`。
- 首次删除仍返回 `preview_required`。复用现有工作区、地图、请求摘要、版本与有效期校验，令牌失配重新确认。独立 MCP 仍消费 `AtlasToolError`。

### 4.2 取消与事务

- `requestApproval` 等待后立即检查 `exec.signal.throwIfAborted()`。宿主可能返回 `cancelled` 而没有抛异常。有取消信号时透传原原因。无信号的 `cancelled` 单独说明审批取消，区别于 `rejected` 和 `unavailable`，仅 `allowed-once` 可继续。
- 工具出队时检查取消。`engine.ts` 在创建、修改的草稿错误包装及最外层捕获前均保留真实取消。信号已取消且异常是原 `signal.reason` 或普通 `AbortError` 时原样抛出。已有结构化业务失败保持原身份，不能仅凭 `signal.aborted` 改写错误。
- `commitToolTransaction` 通过现有提交选项传递可选工具信号。在工具事务开始前、文件写入之间和标记提交前检查取消。`transaction.ts` 让 `CommitError` 保留原始原因，工具路径在确认安全回滚后透传原取消，不改变侧栏 `failed_rolled_back` 契约。回滚或清理失败时保留实际错误与恢复资料。已提交则保留结果和回执，通过相同 `operationId` 核实；清理和恢复继续使用原目录的不可中断端口。

### 4.3 写入复核

- 侧栏 `MapService.request` 保留 `expectedWorkspaceKey` 校验及 `serializeMap` 队列内重新取会话、解析策略的检查，覆盖自动保存、旧格式升级、清理和恢复。两处目录不符统一提示“会话工作目录已变更，请刷新切换至当前工作目录”。
- 工具 `createEnv` 固定来源会话与 `workspaceRoot`，向 `AtlasToolEnv` 提供可选的写入复核回调。DSH 实现从原会话重新调用 `ctx.sandboxPolicy.resolve({ session })`，按 `sameWorkspaceKey` 比对目录，拒绝目录变化或只读降级。MCP 沿用本地只读规则。
- `atlas_create`、`atlas_apply`、`atlas_cleanup_create` 在队列实际开始执行时复核。异步准备后，在写草稿、创建占位、开始正式事务或清理前复核，审批通过后同样复核。相邻无等待的检查可共用。已进入事务不切换工作目录。只读查询、读取、预览不写盘，非本地执行沿用宿主默认拒绝。
