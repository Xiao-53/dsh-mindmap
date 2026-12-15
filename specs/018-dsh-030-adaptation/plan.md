# Implementation Plan: DSH 0.3.0-rc.2+ 宿主适配与运行时升级

**分支** `dev`（独立工作区） · **日期** 2026-12-14 · [功能规范](./spec.md) · [调研依据](./research.md)

---

## 适配目标

将 `@xiao-53/dsh-mindmap` 升级到 `0.5.0` 系列，面向 DSH `>=0.3.0-rc.2 <0.4.0-0`。旧宿主继续使用 `0.4.x`。本轮升级 React 与 Cordis，接入宿主主题、托管样式与引用追加接口，补齐工作树切换与工具取消处理。

## Technical Context

**Language/Version**: TypeScript (`^6.0.3`, ESM, strict, `--experimental-strip-types`), Node.js `^24.22.3 || >=26.13.1`（开发机、CLI 与桌面内置运行时分别核对）

**Primary Dependencies**:
- Runtime `dependencies`: `katex@0.19.1`, `marked@17.0.1`
- Host/Client `peerDependencies`: `@deepseek-ai/cordis@~4.2.0`, `@deepseek-ai/dsh-client-store`, `@deepseek-ai/dsh-error`, `@deepseek-ai/dsh-skill`, `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-typert-protocol`（均 `>=0.3.0-rc.2 <0.4.0-0`）, `react@^19.3.1`, `react-dom@^19.3.1`, `zod@^4.0.0`
- Build & Editor `devDependencies`: `esbuild@^0.27.0`, `@codemirror/*`, `jsdom@^27.4.0`, `@types/react@~19.3`, `@types/react-dom@~19.3`, 全部 `@deepseek-ai/dsh-*@0.3.0-rc.2`（含新增 `dsh-client-ui-theme`、`dsh-error`、`dsh-session-store`）

**Storage**: 工作区文件系统 `dsh-knowledge-maps/`（`library.json`、`map.json`、`layout.json`、独立 Markdown 节点笔记与媒体资源）。保留磁盘格式，按 SC-003 验证原地兼容性。

**Testing**: Node.js 原生测试运行器（`node --experimental-strip-types --test`）+ `jsdom` + 独立隔离 DSH `0.3.0-rc.2` Web 实例两层 E2E（`scripts/e2e-env.mjs` + `agent-browser`）

**Target Platform**: DSH `0.3.0-rc.2+`（`<0.4.0-0`）桌面/Web 原生右侧边栏 + 独立离线桌面浏览器 HTML 导出

**Project Type**: DSH 双端插件包（Node Host 插件 + Browser Client 动态插件包 + Typert RPC 描述 + 独立 MCP Server CLI）

**Performance Goals**: 离线导出的独立 HTML 在断网现代桌面浏览器中 2 秒内完成首屏可交互渲染；子图进入/退出过渡保持 0.5 秒平滑无重影回弹

**约束与范围**

- 沿用原生侧栏、现有存储与手动发送流程。独立 MCP 不引入 DSH 运行时依赖。
- 在线工厂共享宿主 React 运行时。离线查看器作为独立脚本字符串嵌入，导出后无需宿主或网络，不含隐私路径。
- 在 `dev` 工作区完成规划、开发和验收，验收通过后一次性合入 `main`。自动化测试、E2E 与打包按仓库约定分别取得明确授权，未执行项单列。

---

## Constitution Check

对照 [.specify/memory/constitution.md](../../.specify/memory/constitution.md)（v1.2.0）逐条核查：

| 宪章条款 | 门禁状态 | 核查依据（Phase 0 前 & Phase 1 设计后复核） |
| --- | --- | --- |
| **I. 内容生成与界面实现职责分离** | PASS | 本轮完全不修改 DSL/Skill 生成规则或界面模板职责分离边界；`src/server/prompts/` 保持不变。 |
| **II. 独立数据与稳定身份** | PASS | `dsh-knowledge-maps/` 存储格式、稳定身份与无损兼容规则零破坏；只读会话禁止落盘升级。 |
| **III. 用户控制发送与修改保护** | PASS | 改用 `SessionInput.addReferences` 仍仅写入原会话可编辑草稿，支持单步撤销且绝不自动发送；出队及审批后复核 `sandboxPolicy`，切换工作区前保护编辑。 |
| **IV. 官方契约与最小实现** | PASS | 全部变更均基于 `deepseek-ai/deepseek-harness@dsh-v0.3.0-rc.2` 源码与官方升级指南实证，未引入任何额外前端框架、图形库、状态库或新测试框架；最小增量改动。 |
| **V. 一致呈现与可验证交付** | PASS | HTML v17 视觉基准（输入雾霾蓝实心圆、输出灰豆沙空心圆 2px 描边、0.5s 过渡动画）保持不变；`quickstart.md` 明确区分静态检查、契约测试与真机验收及未验证项标注规则。 |
| **产品与交付边界** | PASS | [项目宪章](../../.specify/memory/constitution.md)已于 `2026-12-15` 按 FR-012 经用户确认修订至 `v1.2.0`，目标宿主同步为 DSH `>=0.3.0-rc.2 <0.4.0-0`、Node.js `^24.22.3 || >=26.13.1`（兼容依据见 [research.md](./research.md)）。 |

已对照[存储契约](../../docs/mindmap-storage-format.md)与[创作规则](../../docs/mindmap-authoring-prompts.md)。保留原有地图身份、布局、DSL 与 `/mindmap` 职责。以上为设计核对，宿主行为与写入保护待验证。

---

## Project Structure

### Documentation (this feature)

```text
specs/018-dsh-030-adaptation/
├── spec.md                              # 本轮功能规范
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

### 代码范围与实施顺序

WP1 提供依赖和构建基础。WP2、WP3 共用 `AtlasPane.tsx`，先接入宿主属性再调整引用和导航。WP4 可在 WP1 后独立实施。WP5 汇总验证与交付记录。接口细节见[宿主与客户端契约](./contracts/host-client-contracts.md)，状态变化见[数据模型](./data-model.md)。

## 实施计划

### WP1　依赖清单与构建（FR-002、FR-003、FR-008b、FR-010）

- 在支持的 Node.js 环境更新 `package.json`、`package-lock.json` 与 `scripts/build.mjs`。按契约 1、2 对齐 `0.5.0-preview.1`、DSH、Cordis、React 和类型依赖，核对不支持版本的提示。
- 在线工厂外置 `react-dom` 及其子路径，输出三张托管样式表。同步移除 `src/client/index.tsx` 的手动样式注入，避免重复加载。离线入口保持独立打包。
- 核对安装依赖无 peer 冲突，构建后分别检查在线工厂与离线脚本的依赖边界。

### WP2　React 19、主题与样式隔离核对（FR-001、FR-003、FR-004、FR-008a、FR-008b）

- 在 `src/client/` 下调整 `index.tsx`、`register-sidebar.tsx`、`AtlasPane.tsx` 与 `theme.ts`。接入 `ui-slots/client` 与宿主 `theme` 服务，在线图库与阅读页共用宿主主题状态和临时覆盖，离线阅读保持独立。
- 修正 19 处无参 `useRef`，涉及 `AtlasPane`、`useLibraryCatalog`、`InlineMarkdownField`、`MapLibrary`、`MapViewport`、`MarkdownNoteEditor`、`NodeCard`、`NoteInspector`。
- 按契约 3.4 确认全仓无挂载至 `document.body` 的浮层（正文菜单挂 `menu.panel`、节点菜单在 `.content-area`、内嵌图块在编辑器子树，均处于 `[data-plugin]` 内），保留既有挂载与定位逻辑，不引入冗余的 `DocumentPortal` 迁移。
- 客户端最终类型检查在 WP3 移除旧输入接口后执行。

### WP3　引用、导航与切库（FR-005、FR-006、FR-007c、FR-008c、FR-009b）

- `src/client/register-sidebar.tsx`、`insert-reference.ts`、`AtlasPane.tsx`、`hooks/useReadingController.ts`、`reading-controller.ts` 改用 `addReferences`。首次插入与重试均核对原会话、实时工作目录和可写状态，保留失败快照。
- `open-completed-map.ts` 按会话、工作区和操作识别实时结果。`reading-controller.ts` 对立即打开、点击“查看更新”和历史引用回跳分别校验来源，保留编辑、拖拽、核对引用和待核实保存的保护。
- `hooks/useLibraryCatalog.ts` 与 `reading-controller.ts` 区分同目录刷新、后台更新与手动切库。实现跨目录刷新前的 `guard`、取消留在原图、确认后释放旧监听和编辑上下文、加载新库并恢复监听。旧目录同 ID 地图不得自动接管。
- 核对客户端类型检查、四类引用与 A → B → A 的切换行为。

### WP4　工具执行与写入边界（FR-005、FR-007、FR-007a、FR-007b、FR-009、FR-009a）

- `src/server/tools/index.ts` 负责 DSH 错误适配、审批取消透传与实时策略读取。`tools/engine.ts` 在出队进入写操作时及审批返回后调用宿主提供的复核回调（必要时在 `verifyCreate`/`verifyApply` 顺带复核），覆盖无需审批的创建、修改及草稿。
- `map-service.ts` 保留侧栏队列内复核，对齐两处 `workspace_changed` 提示。保留只读查询、读取和预览，禁止只读落盘迁移。
- `tools/engine.ts` 与 `transaction.ts` 按契约 4.2 在事务前（出队、占位前、既有 `verifyCreate`/`verifyApply`）检查并透传真实取消；`CommitError` 保留可选原始 `cause`，工具路径在确认安全回滚后还原取消，不侵入 `unabortableStorage` 的文件写入循环，保持已提交结果、恢复资料与操作回执不变。独立 MCP 继续使用原业务错误格式。
- 核对 `src/index.ts`、`src/server/prompts/register.ts` 的注册与释放，保留 `/mindmap` 和七个工具的内容契约。
- 核对 Host 类型、取消在宿主中的分类、智能体可读的失败字段和磁盘结果。

### WP5　测试与交付（FR-011、FR-012，SC-001 至 SC-010）

- 调整 `tests/integration/` 下 `client-contract.test.ts`、`reference.test.ts`、`dom.test.ts`、`atlas-tools-internal.test.ts` 和 `host-contract.test.ts`，覆盖契约 1–4 的变化。逐项验收见 [quickstart.md](./quickstart.md)。
- 核对 `scripts/e2e-env.mjs` 的隔离工作区、运行时与启动参数。同步 `README.md` 安装要求、`AGENTS.md` 和 `docs/dsh-development.md`，区分新目标与历史发行版。
- 记录类型检查和构建结果。获授权后执行自动化测试与隔离 E2E，按实际情况列出通过、失败和未执行项。构建完成不能替代 SC-004 或真机验收。

## 待确认与待实测

- 宪章目标版本已按 FR-012 经用户确认修订至 `v1.2.0`（2026-12-15）。
- SC-009 在普通和样式隔离两种模式分别验证 KaTeX 字体与动画。分表注册便于单独定位问题，浏览器对 `@scope` 内 `@font-face` 的实际支持仍待记录。
