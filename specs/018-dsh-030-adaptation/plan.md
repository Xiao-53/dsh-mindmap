# Implementation Plan: DSH 0.3.0-rc.2+ 宿主适配与运行时升级

**Branch**: `dev`（独立工作区 `C:\Users\Xiao\mypython\learn-dev`，规范目录 `specs/018-dsh-030-adaptation`） | **Date**: 2026-12-14 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/specs/018-dsh-030-adaptation/spec.md`

---

## Summary

将 `@xiao-53/dsh-mindmap` 从 DSH `0.2.2-rc.3`（React 18 / Cordis 4.1）直接升级并适配至面向 DSH `0.3.0-rc.2+`（React 19.3 / Cordis 4.2），版本号升至 `0.5.0` 系列，宿主兼容范围严格锁定 `>=0.3.0-rc.2 <0.4.0-0`，放弃 `0.2.x` 向下兼容。

技术方案基于对 `deepseek-ai/deepseek-harness@dsh-v0.3.0-rc.2` 源码的逐项核验（详见 [research.md](./research.md)）：
1. **依赖与构建升级**：升级清单与 26+ 个 DSH 依赖至 `0.3.0-rc.2`、`@deepseek-ai/cordis` 至 `~4.2.0`、`react`/`react-dom` 至 `^19.3.1`、`engines.node` 至 `^24.22.3 || >=26.13.1`；修复 `scripts/build.mjs` 漏外置 `react-dom`/`react-dom/client` 的隐患，并将客户端样式迁至 `window.__ModuleLoader__.load({ id, factory, meta })` 由宿主 `DocumentStyles` 托管。
2. **React 19 与 0.3.0 客户端契约对齐**：修复 16 处无参 `useRef<T>()`；将 `ui-slots` 导入迁至 `/client`；接入 `props.useTheme(s => s.active.colorScheme)` 同步宿主主题；使用 `props.useDocumentPortal()` 承载正文右键浮动菜单以兼容样式隔离；改用 `SessionInput.addReferences` + `canInsertReferences` 实现无 `draftRev` 竞态且支持单步撤销的引用插入。
3. **服务端结构化错误与 Worktree 边界加固**：通过 `@deepseek-ai/dsh-error` 的 `HarnessError` 在 DSH 工具适配层包装 `AtlasToolError`（完整保留智能体所需 JSON 业务负载、保持独立 MCP 服务零 DSH 依赖，并原样透传 `AbortError` 供宿主识别 `ABORTED`）；在审批返回后增加一次 `sandboxPolicy` 权限/工作目录复核，完善 `workspace_changed` 刷新提示并守住既有未保存保护与跨目录引用隔离。
4. **测试、文档与验收对齐**：适配契约测试、工具集成测试与 React 19 DOM 测试，核验 `0.3.0-rc.2` 两层 E2E 流程，同步更新仓库宿主版本说明文档。

---

## Technical Context

**Language/Version**: TypeScript (`^6.0.3`, ESM, strict, `--experimental-strip-types`), Node.js `^24.22.3 || >=26.13.1`（本机开发机当前 `v24.19.0`，实施前须先升级至 `>=24.22.3`）

**Primary Dependencies**:
- Runtime `dependencies`: `katex@0.19.1`, `marked@17.0.1`
- Host/Client `peerDependencies`: `@deepseek-ai/cordis@~4.2.0`, `@deepseek-ai/dsh-client-store`, `@deepseek-ai/dsh-error`, `@deepseek-ai/dsh-skill`, `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-typert-protocol`（均 `>=0.3.0-rc.2 <0.4.0-0`）, `react@^19.3.1`, `react-dom@^19.3.1`, `zod@^4.0.0`
- Build & Editor `devDependencies`: `esbuild@^0.27.0`, `@codemirror/*`, `jsdom@^27.4.0`, `@types/react@~19.3`, `@types/react-dom@~19.3`, 全部 `@deepseek-ai/dsh-*@0.3.0-rc.2`（含新增 `dsh-client-ui-theme`、`dsh-error`、`dsh-session-store`）

**Storage**: 工作区文件系统 `dsh-knowledge-maps/`（`library.json`、`map.json`、`layout.json`、独立 Markdown 节点笔记与媒体资源）——**本轮零存储格式变更，100% 原地向后兼容**

**Testing**: Node.js 原生测试运行器（`node --experimental-strip-types --test`）+ `jsdom` + 独立隔离 DSH `0.3.0-rc.2` Web 实例两层 E2E（`scripts/e2e-env.mjs` + `agent-browser`）

**Target Platform**: DSH `0.3.0-rc.2+`（`<0.4.0-0`）桌面/Web 原生右侧边栏 + 独立离线桌面浏览器 HTML 导出

**Project Type**: DSH 双端插件包（Node Host 插件 + Browser Client 动态插件包 + Typert RPC 描述 + 独立 MCP Server CLI）

**Performance Goals**: 离线导出的独立 HTML 在断网现代桌面浏览器中 2 秒内完成首屏可交互渲染；子图进入/退出过渡保持 0.5 秒平滑无重影回弹

**Constraints**:
- 严守原生侧栏接入，不引入第三方图形库或全局状态库，保持独立 MCP Server 零 DSH 运行时依赖；
- `lib/client.js` 不得内联 `react`/`react-dom` 副本，离线 HTML 导出不得包含宿主依赖、外部网络请求或隐私路径；
- 仅在用户明确要求时执行自动化 E2E 与打包，未执行项交付时如实标注；所有规划、开发、修复与验收均在独立 `dev` 工作区完成，验收通过后一次性合并回 `main`。

**Scale/Scope**: 约 18–22 个文件的定向增量适配（核心代码变动约 200–260 行，测试与文档同步更新），零架构重写。

---

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

对照 [.specify/memory/constitution.md](../../.specify/memory/constitution.md)（v1.1.0）逐条核查：

| 宪章条款 | 门禁状态 | 核查依据（Phase 0 前 & Phase 1 设计后复核） |
| --- | --- | --- |
| **I. 内容生成与界面实现职责分离** | PASS | 本轮完全不修改 DSL/Skill 生成规则或界面模板职责分离边界；`src/server/prompts/` 保持不变。 |
| **II. 独立数据与稳定身份** | PASS | `dsh-knowledge-maps/` 存储格式、稳定身份与无损兼容规则零破坏；只读会话禁止落盘升级。 |
| **III. 用户控制发送与修改保护** | PASS | 改用 `SessionInput.addReferences` 仍仅写入原会话可编辑草稿，支持单步撤销且绝不自动发送；审批返回后增加 `sandboxPolicy` 复核进一步强化修改保护。 |
| **IV. 官方契约与最小实现** | PASS | 全部变更均基于 `deepseek-ai/deepseek-harness@dsh-v0.3.0-rc.2` 源码与官方升级指南实证，未引入任何额外前端框架、图形库、状态库或新测试框架；最小增量改动。 |
| **V. 一致呈现与可验证交付** | PASS | HTML v17 视觉基准（输入雾霾蓝实心圆、输出灰豆沙空心圆 2px 描边、0.5s 过渡动画）保持不变；`quickstart.md` 明确区分静态检查、契约测试与真机验收及未验证项标注规则。 |
| **产品与交付边界（第 65 行：目标宿主版本）** | **SYNC PENDING** | 宪章当前第 65 行记载目标宿主为 `v0.2.2-rc.3`（“目标版本调整时必须重新核查官方兼容性依据并记录结论”）。现已完成官方兼容性核查并记录于 `research.md`，按宪章 Governance 第 106 条“须经用户明确要求或认可”，不在此计划步骤静默改写宪章，**列为显式同步待办，待用户许可后将宪章第 65 行修订为 `v0.3.0-rc.2+`（v1.1.1 / v1.2.0）**。 |

**门禁结论**：无原则违规，设计通过 Phase 0 与 Phase 1 复核；仅宪章目标宿主版本文本待用户确认后同步修订。

---

## Project Structure

### Documentation (this feature)

```text
specs/018-dsh-030-adaptation/
├── spec.md                              # 已定稿并精简收敛的功能规范
├── plan.md                              # 本文件（技术实施计划）
├── research.md                          # Phase 0 上游 0.3.0-rc.2 实证调研结论
├── data-model.md                        # Phase 1 清单、样式、主题、引用、错误与工作区状态模型
├── quickstart.md                        # Phase 1 验证与真机验收操作指南
├── checklists/
│   └── requirements.md                  # 需求质量审核清单
├── contracts/
│   └── host-client-contracts.md         # Phase 1 精确接口契约（manifest/build/client/server）
└── tasks.md                             # Phase 2 任务清单（由 $speckit-tasks 生成，本阶段不创建）
```

### Source Code (repository root: `C:\Users\Xiao\mypython\learn-dev`)

仅列出本轮适配将触及的现有目录与文件（不新增无用途目录）：

```text
package.json                             # 版本 0.5.0-preview.1、engines、peer/devDeps、dsh.client.inject
package-lock.json                        # npm install 同步 0.3.0-rc.2 & React 19 & Cordis 4.2 锁文件
scripts/
└── build.mjs                            # external 补 react-dom/react-dom/client；输出 meta().stylesheets
src/
├── client/
│   ├── index.tsx                        # inject 增加 'theme'；移除手动 document.head.append(style)
│   ├── register-sidebar.tsx             # 暴露 addReference (canInsertReferences + addReferences)；引入 ui-theme 类型
│   ├── AtlasPane.tsx                    # ui-slots/client 导入；消费 useTheme & useDocumentPortal；修 3 处 useRef
│   ├── theme.ts                         # 支持在线 hostTheme 驱动与宿主切换清空 override，保留离线逻辑
│   ├── insert-reference.ts              # 移除 TokenSpan/draftRev，改调 addReference
│   ├── reading-controller.ts            # 去除 captureInsertion/span 依赖；确认切目录刷新与跨目录引用防护
│   ├── hooks/
│   │   ├── useLibraryCatalog.ts         # 修 2 处 useRef；核对切目录刷新与未保存保护衔接
│   │   └── useReadingController.ts      # 适配 addReference 回调签名
│   └── components/
│       ├── InlineMarkdownField.tsx      # 修 1 处 useRef
│       ├── MapLibrary.tsx               # 修 2 处 useRef
│       ├── MapViewport.tsx              # 修 2 处 useRef
│       ├── MarkdownNoteEditor.tsx       # 修 4 处 useRef；右键菜单改用 DocumentPortal（保留回退）
│       ├── NodeCard.tsx                 # 修 2 处 useRef
│       ├── NodeEditor.tsx               # 透传 DocumentPortal 至 MarkdownNoteEditor
│       └── NoteInspector.tsx            # 修 3 处 useRef
└── server/
    ├── map-service.ts                   # 明确 workspace_changed 提示含“请刷新切换至当前工作目录”
    └── tools/
        └── index.ts                     # DshAtlasToolError extends HarnessError；AbortError 透传；审批后复核 sandboxPolicy
tests/
└── integration/
    ├── client-contract.test.ts          # 适配 meta().stylesheets、react-dom external、inject、addReferences、SC-005 版本矩阵
    ├── atlas-tools-internal.test.ts     # 新增 HarnessError/JSON 保留、AbortError 透传、审批后权限/目录变化测试
    └── dom.test.ts                      # 适配 React 19 + addReference + useTheme + DocumentPortal
AGENTS.md                                # 同步目标宿主版本说明至 v0.3.0-rc.2+
docs/dsh-development.md                  # 同步目标宿主版本与工具说明
```

**Structure Decision**: 完全沿用现有单仓库双端插件结构（`src/server`、`src/client`、`src/shared`、`src/mcp`、`scripts/`、`tests/`），不新增子包或中间抽象层，每个改动直接落在对应模块边界内。

---

## Implementation Strategy & Module Breakdown

为便于后续通过 `$speckit-tasks` 拆解并由 Neon 与 Codex 在 `dev` 工作区协同实施与交叉审核，按依赖关系划分为 **5 个低耦合工作包**：

### WP1：运行环境、依赖清单与构建产物升级（基础底座）
- **前置**：确认本机 Node.js 已升级至 `>=24.22.3`（或 `>=26.13.1`）。
- **改动文件**：`package.json`、`package-lock.json`、`scripts/build.mjs`。
- **要点**：按 [Contract 1](./contracts/host-client-contracts.md#contract-1-packagejson-插件清单契约) 与 [Contract 2](./contracts/host-client-contracts.md#contract-2-客户端构建产物与托管样式契约scriptsbuildmjs--libclientjs) 更新版本、引擎范围、全部 `0.3.0-rc.2` / React 19 / Cordis 4.2 依赖；补齐 `react-dom` / `react-dom/client` 为 `external`；客户端打包输出 `meta().stylesheets`（`atlas.css`、`dark.css`、`katex-math.css`）。
- **门禁**：`npm.cmd install` 成功，无 peer 冲突报错；`npm.cmd run build` 产出有效 `lib/client.js` 且不含内联 `react`/`react-dom`。

### WP2：React 19 类型、托管样式、原生主题与文档浮层适配（前端底座）
- **改动文件**：`src/client/index.tsx`、`src/client/AtlasPane.tsx`、`src/client/theme.ts`、`src/client/components/{InlineMarkdownField,MapLibrary,MapViewport,MarkdownNoteEditor,NodeCard,NodeEditor,NoteInspector}.tsx`、`src/client/hooks/useLibraryCatalog.ts`。
- **要点**：
  - 修复全部无参 `useRef<T>()` 为 `useRef<T | undefined>(undefined)`；
  - `ui-slots` 导入改为 `@deepseek-ai/dsh-client-ui-slots/client`；
  - `src/client/index.tsx` 增加 `'theme'` 注入并删除手动 `<style>` 插入；
  - 按 [Contract 3](./contracts/host-client-contracts.md#contract-3-客户端-slot主题浮层与引用插入契约) 接入 `props.useTheme(s => s.active.colorScheme)` 与 `props.useDocumentPortal()`，确保离线导出与单测兜底不受影响。
- **门禁**：`tsc -p tsconfig.client.json` 0 报错。

### WP3：新版无竞态引用插入与 Worktree 刷新衔接（前端交互）
- **改动文件**：`src/client/register-sidebar.tsx`、`src/client/insert-reference.ts`、`src/client/reading-controller.ts`、`src/client/hooks/useReadingController.ts`、`src/client/AtlasPane.tsx`。
- **要点**：
  - 按 [Contract 3.5](./contracts/host-client-contracts.md#contract-3-客户端-slot主题浮层与引用插入契约) 切换为 `canInsertReferences()` + `addReferences([ref])`，移除 `TokenSpan`/`captureInsertion`/`draftRev`；
  - 核对并保留既有未保存编辑保护（`guard`）、自动打开防打扰（`pendingAutoOpen`）、手动刷新切工作目录释放旧监听、以及历史引用跨目录同 ID 防误定位校验。
- **门禁**：客户端类型检查通过，四类引用插入/失败重试与跨目录引用校验逻辑清晰闭环。

### WP4：服务端结构化工具错误、取消透传与审批后复核（宿主侧）
- **改动文件**：`src/server/tools/index.ts`、`src/server/map-service.ts`。
- **要点**：
  - 按 [Contract 4](./contracts/host-client-contracts.md#contract-4-服务端工具错误取消透传与审批后复核契约) 引入 `@deepseek-ai/dsh-error` 的 `HarnessError`，用 `DshAtlasToolError` 包装 `AtlasToolError`（保留完整 JSON `message` 负载、保持 `src/server/tools/engine.ts` 与 `src/mcp/` 零 DSH 依赖）；
  - 原样透传 `AbortError` / `signal.reason` 不做错误包装；
  - 在 `requestApproval` 返回 `'allowed-once'` 后复核一次 `ctx.sandboxPolicy.resolve({ session })`，并统一 `workspace_changed` 刷新提示文案。
- **门禁**：`tsc -p tsconfig.host.json` 0 报错；`src/mcp/` 保持独立可运行。

### WP5：测试套件适配、文档更新与验收核对（验证收口）
- **改动文件**：`tests/integration/{client-contract,atlas-tools-internal,dom}.test.ts`、`AGENTS.md`、`docs/dsh-development.md`（若用户许可则同步 `.specify/memory/constitution.md` 第 65 行）。
- **要点**：
  - 补齐 `SC-005` 版本边界矩阵、托管样式与 `react-dom` external、`addReferences`、`HarnessError` + JSON 负载保留、`AbortError` 透传、审批返回后目录/权限变化拦截、React 19 DOM 渲染等自动化测试；
  - 核对 `scripts/e2e-env.mjs` 对 `0.3.0-rc.2` 的适配（实际 E2E 执行按仓库约定在用户明确要求时运行）；
  - 按 [quickstart.md](./quickstart.md) 逐项记录 `SC-001` 至 `SC-010` 验收状态与未验证项。
- **门禁**：`npm.cmd run typecheck && npm.cmd run build && npm.cmd test` 100% 通过。

---

## Complexity Tracking

本次方案严格遵循最小实现与官方契约，**无宪章核心原则违规**。仅记录两项需要协同跟踪的治理与边界项：

| Item | Why Needed | Mitigation / Tracking |
| --- | --- | --- |
| 宪章第 65 行目标宿主版本文本待同步（`v0.2.2-rc.3` → `v0.3.0-rc.2+`） | 用户已明确放弃 `0.2.x` 并切至 `0.3.0-rc.2+`，但宪章 Governance 第 106 条禁止静默修改宪章 | 在交付本 Plan 时请用户确认是否同步修订 `.specify/memory/constitution.md`（不改变 5 大核心原则，属补丁/边界同步）。 |
| 实验性 `style` 隔离下 `katex-math.css` 内 `@font-face` 的浏览器 `@scope` 行为 | 上游 `DocumentStyles` 在开启 `__unstable_enable_client_isolation: style` 时会将每张表包入 `@scope (...)` | 将 `katex-math.css` 与 `atlas.css`/`dark.css` 拆为独立表项防止级联影响，在 `SC-009` 验证阶段实测并如实记录结果与限制。 |
