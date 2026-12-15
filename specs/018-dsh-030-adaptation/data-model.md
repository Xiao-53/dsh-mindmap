# Data Model: DSH 0.3.0-rc.2+ 宿主适配与运行时升级

**Feature**: `018-dsh-030-adaptation` | **Date**: 2026-12-14

本次升级不改变磁盘持久化存储格式（`dsh-knowledge-maps/` 下的 `library.json`、`map.json`、`layout.json` 与节点 Markdown 笔记按 SC-003 核对向后兼容性）。本文档描述本次适配涉及的**清单契约模型、运行时状态模型与交互边界模型**。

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

offline (离线 HTML 导出)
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
| 插入入口 | `insertReference(ref: ReferenceInsert, span: TokenSpan): boolean` | `addReference(ref: ReferenceInsert, workspaceKey: string): boolean`（内部经 `canInsertReferences()` + `addReferences([ref])`） |
| 选区捕获 | 依赖 `inputActions.captureInsertion()` 预抓 `{ start, end, draftRev }` | 无需预抓 span；由宿主 `DraftEditorRuntime.insertFileReferences` 实时读取当前选区末端或草稿末尾 |
| `PendingInsertion` | `{ snapshot, sessionId, span }` | `{ snapshot, sessionId }`（`snapshot.workspaceKey` 已内置工作区身份） |
| 失败兜底 | 保留 `pending`，拒绝向其他会话写入 | 首次和手动重试都核对原会话、`sessionDirectory` 与输入框状态，失败保留 `pending` |
| 撤销行为 | 依赖替换 span | 宿主 `PASTE_TAG` 独立单步撤销，保留原有草稿文本、选中文字、引用与附件 |

---

## 5. 工具结果与导航（FR-007c）

- 实时调用以 `callId` 关联工具名、来源会话和调用时的 `workspaceKey`。结果按当前会话内的 `(工作区, operationId)` 去重。来源目录只用于客户端导航，不增加智能体输出字段。
- `AtlasNavigation` 的自动打开参数与 `pendingAutoOpen` 均携带 `{ mapId, workspaceKey }`。收到结果和点击“查看更新”时都比对实时目录及当前侧栏所属目录。清理成功只通知相应目录的列表。
- 历史引用沿用 `ReferenceSnapshot`，保留原文与来源。来源不符时显示快照，不按同 ID 重定位。

## 6. 工作区与刷新（FR-009 至 FR-009b）

区分侧栏正在展示的目录、宿主此刻的会话目录、写入请求绑定的来源目录。三者在切换工作树后可以短暂不同。

| 时点 | 身份与状态变化 |
| --- | --- |
| 进入或退出工作树 | 侧栏保留原画面，实时目录由 `sessionDirectory` 读取。后台通知不切库。 |
| 手动刷新 | 同目录刷新当前图。跨目录经 `guard`，取消则留在原图，允许离开后解绑旧监听与编辑上下文，再加载新库并恢复监听。 |
| 侧栏或工具出队 | 复核来源会话、`workspaceRoot` 和权限。目录不符返回 `workspace_changed`，只读返回 `permission_denied`。 |
| 正式提交 / 取锁前 | `verifyCreate`、`verifyApply` 及 `cleanupCreateWithPorts` 取锁前复核当前有效策略与删除令牌有效期（`PREVIEW_TTL_MS`），未落盘的旧写入停止。删除令牌仍绑定原目录、地图、请求摘要、指纹及有效期。 |
| 事务进入落盘后 | 沿用原目录 `unabortableStorage` 边界完成提交或回滚，不将事务转移到新目录，不在文件写入循环间人为打断。 |

## 7. 工具结束状态（FR-007a、FR-007b）

| 实际结果 | DSH 边界行为 |
| --- | --- |
| 业务失败 | `DshAtlasToolError` 保留原 JSON、错误码和原因，独立 MCP 保留 `AtlasToolError`。 |
| 宿主工具策略拒绝 / 取消 | 由 DSH `tools/pre-execute` 与审批流水线统一治理，不进入插件工具体；插件内不硬编码 `ctx.approval.request()`，避免 `workspace-write` + `never` 下合法两步删除被死锁。 |
| 未开始写入或已安全回滚的取消 | 原样上抛取消原因，由宿主判定 `ABORTED`。 |
| 回滚或清理失败 | 保留恢复资料和实际错误，不能报告为已安全回滚。 |
| 已提交后取消 | 以磁盘及原操作回执为准。宿主回合显示取消不代表提交已撤销。 |

各检查点与字段见[契约 3 和 4](./contracts/host-client-contracts.md)。
