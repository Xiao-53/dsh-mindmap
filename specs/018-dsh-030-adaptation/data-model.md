# Data Model: DSH 0.3.0-rc.2+ 宿主适配与运行时升级

**Feature**: `018-dsh-030-adaptation` | **Date**: 2026-12-14

本次升级不改变磁盘持久化存储格式（`dsh-knowledge-maps/` 下的 `library.json`、`map.json`、`layout.json` 与节点 Markdown 笔记保持 100% 向后兼容）。本文档描述本次适配涉及的**清单契约模型、运行时状态模型与交互边界模型**。

---

## 1. 插件兼容与模块清单（Plugin Manifest Model）

位于 `package.json`，由 DSH `0.3.0-rc.2+` 启动器与 `dsh-client-modules` 解析校验：

| 字段 | 0.2.2-rc.3 旧值 | 0.3.0-rc.2+ 目标值 | 校验规则 |
| --- | --- | --- | --- |
| `version` | `0.4.9` | `0.5.0-preview.1`（正式发布为 `0.5.0`） | 合法 SemVer，区分 0.4.x（DSH 0.2.x）与 0.5.x（DSH 0.3.x） |
| `engines.node` | `>=24.9.0` | `^24.22.3 \|\| >=26.13.1` | 与 DSH 0.3.0-rc.2 一致；拒绝 24.19.0 / 25.0.0 / 26.13.0 |
| `engines.dsh` | `>=0.2.2-alpha.3 <0.3.0-0` | `>=0.3.0-rc.2 <0.4.0-0` | 接受 `0.3.0-rc.2`、`0.3.0`、`0.3.1`；拒绝 `0.2.2`、`0.3.0-rc.1`、`0.4.0-0`、`0.4.0-rc.1`、`0.4.0` |
| `peerDependencies.@deepseek-ai/cordis` | `~4.1.0` | `~4.2.0` | 匹配 DSH 0.3.0-rc.2 内置 Cordis 4.2.0 |
| `peerDependencies.react` / `react-dom` | `react: ^18.2.0`（缺 `react-dom`） | `react: ^19.3.1`, `react-dom: ^19.3.1` | 共享宿主模块表提供的 React 19 运行时 |
| `peerDependencies.@deepseek-ai/dsh-*` | 4 包锁 `<0.3.0-0` | 5 包（新增 `@deepseek-ai/dsh-error`）均设为 `>=0.3.0-rc.2 <0.4.0-0` | 与 `engines.dsh` 保持同界 |
| `dsh.client.inject` | 含 `dsh-client-store`，不含 `ui-theme` | 移除 `dsh-client-store`，增加 `@deepseek-ai/dsh-client-ui-theme` | 仅列动态客户端插件依赖 |

---

## 2. 客户端模块元数据模型（Client Module Stylesheet Metadata）

由 `scripts/build.mjs` 封装于 `lib/client.js` 尾部的 `window.__ModuleLoader__.load({ id, factory, meta })`：

```text
ClientModuleMeta
└── stylesheets: Record<StylesheetPath, { text: (ctx: { asset(ref: string): string }) => string }>
    ├── "src/client/styles/atlas.css"      -> 主界面、画布、编辑器与组件样式（含 @keyframes）
    ├── "src/client/styles/dark.css"       -> 暗色语义 Token 覆写样式
    └── "src/client/styles/katex-math.css" -> 内嵌 WOFF2 dataurl 的 KaTeX 数学样式（含 @font-face）
```

- **生命周期约束**：
  - 安装：由宿主 `DocumentStyles` 在挂载前同步生成 `<style data-plugin="@xiao-53/dsh-mindmap" data-path="...">`；
  - 回收：插件停用、卸载或热重载时由宿主自动移除，插件 `apply()` 不再手动操作 `document.head`；
  - 隔离模式：当宿主配置 `__unstable_enable_client_isolation: style` 时，宿主对每张表独立执行 `scopeStylesheet`，分拆 3 表可防止单表限制影响其他样式表。

---

## 3. 主题解析与状态流转（Theme State Model）

```text
online (宿主侧栏)
  ├── 初始/同步状态: hostTheme = props.useTheme(s => s.active.colorScheme)  ('light' | 'dark')
  ├── 用户点击侧栏切换按钮: override = 'light' | 'dark'（仅内存临时覆写，不写宿主设置）
  └── 宿主切换主题 (hostTheme 变化): 自动清空 override -> 恢复同步为最新 hostTheme

offline (离线 HTML 导出 / 独立单测)
  ├── 优先级 1: 内存 override
  ├── 优先级 2: localStorage['dsh-mindmap-offline-theme']
  └── 优先级 3: window.matchMedia('(prefers-color-scheme: dark)') -> 默认 'light'
```

- **不变量**：
  - 绝不依据 `ThemeSnapshot.preference`（可能为 `'system'`）或 `ThemeSnapshot.active.id`（可能是第三方自定义主题）分支明暗；仅读取 `active.colorScheme`；
  - 离线 HTML 完全不引用任何 DSH 服务或 `useTheme`。

---

## 4. 引用插入与待重试模型（Reference Insertion Model）

| 概念 | 0.2.2-rc.3 旧模型 | 0.3.0-rc.2+ 目标模型 |
| --- | --- | --- |
| 插入入口 | `insertReference(ref: ReferenceInsert, span: TokenSpan): boolean` | `addReference(ref: ReferenceInsert): boolean`（内部经 `canInsertReferences()` + `addReferences([ref])`） |
| 选区捕获 | 依赖 `inputActions.captureInsertion()` 预抓 `{ start, end, draftRev }` | 无需预抓 span；由宿主 `DraftEditorRuntime.insertFileReferences` 实时读取当前选区末端或草稿末尾 |
| `PendingInsertion` | `{ snapshot, sessionId, span }` | `{ snapshot, sessionId }`（`snapshot.workspaceKey` 已内置工作区身份） |
| 失败兜底 | 保留 `pending`，拒绝向其他会话写入 | 保持不变：会话切换/关闭、输入框冻结或工作区不符时保留 `pending` 并提示仅回原上下文重试 |
| 撤销行为 | 依赖替换 span | 宿主 `PASTE_TAG` 独立单步撤销，保留原有草稿文本、选区与附件 |

---

## 5. 工具结构化失败与取消模型（Tool Failure & Cancellation Model）

```text
AtlasToolEngine.execute(...)
  ├── 正常返回 -> Lossless JSON 规范值 -> output.render(...)
  ├── 取消路径 (exec.signal.aborted 且异常为 signal.reason 或 AbortError)
  │     └── 适配层原样透传 -> DSH ToolExecutionPipeline 归类为 ABORTED
  └── 业务失败 (AtlasToolError / AtlasError)
        ├── 适配层检查取消标志（避免取消被错包）
        └── 包装为 DshAtlasToolError extends HarnessError:
              ├── name: 'AtlasToolError'（供宿主 errorInfo.name 识别）
              ├── code: err.code / err.status（供宿主 errorInfo.code 识别）
              ├── message: 原样保留规范 JSON 字符串（含 status, message, diagnostics,
              │            draftDir, draftFile, notesDir, expectedFingerprint,
              │            affectedIds, removals, previewToken）
              └── cause: 原异常对象
```

---

## 6. 会话工作区上下文与写入前复核（Session Workspace Context）

- **实体属性**：`{ sessionId: SessionId, workspaceRoot: string, mode: 'read-only' | 'workspace-write' | 'danger-full-access' }`
- **检查点（状态转移防越界）**：
  1. **RPC 入口（`MapService.request`）**：校验 `expectedWorkspaceKey` 与 `workspaceFileScope.workspaceRoot` 一致，写操作再校验 `ctx.sandboxPolicy.resolve({ session })` 非 `read-only` 且 `policy.workspaceRoot` 一致；不一致抛出 `workspace_changed`（提示“会话工作目录已变更，请刷新切换至当前工作目录”）。
  2. **工具执行入口（`tools/index.ts` `createEnv`）**：捕获当前 `policy = ctx.sandboxPolicy.resolve({ session: exec.agent.session })` 与 `workspaceRoot`。
  3. **审批返回后复核（`tools/index.ts` `requestApproval`）**：用户点击允许（`'allowed-once'`）后、正式落盘前，重新调用 `ctx.sandboxPolicy.resolve({ session: exec.agent.session })` 复核 `mode` 未降级为 `read-only` 且 `workspaceRoot` 未漂移。
  4. **侧栏手动刷新切目录**：走既有未保存编辑保护（可取消）；确认后释放旧目录 `watch`/`watchLibrary`、清空旧工作区上下文并重载新目录导图库。
  5. **历史引用回跳**：强校验 `sameWorkspaceKey(reference.workspaceKey, currentWorkspaceKey)`，跨目录即使 `mapId` 相同也不误跳转，展示快照与工作区不符提示。
