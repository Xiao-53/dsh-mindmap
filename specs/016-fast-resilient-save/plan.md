# Implementation Plan: 导图高速无感保存与异常可恢复保障

**Branch**: `016-fast-resilient-save`（功能规划目录标识；当前 Git 分支保持 `main`） | **Date**: 2026-12-01 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from [specs/016-fast-resilient-save/spec.md](spec.md)

## Summary

针对当前编辑与节点拖拽保存耗时过长、点击交互被同步阻塞，以及保存失败/中断锁定后可能陷入死循环弹窗甚至导图永久报废的问题，本方案坚持**最小交互增量**原则（尽量复用既有按钮，不堆砌多余 UI 和高风险合并引擎），从五个层面彻底重构保存与恢复链路：

1. **服务端读校验极速化**：在 `createHostFiles` 缓存单次请求的固定锚点目录解析；`readSnapshot` 改为有界并发读取并用轻量 `port.verify`（`stat`）替代整文件双读；引入有界 LRU 已验快照缓存（`VerifiedSnapshotEntry`，每次复用均做全文件并发 `stat` 版本+身份校验）；`commitEdit` 砍掉 4 遍冗余全图 `readSnapshot`，改为内存候选校验与写入后增量算指纹。
2. **单文件轻量原子写与多文件完整事务分层**：纯单文件变动（如拖拽 `layout.json` 或仅改既有单篇 `.md`）在检查锁文件缺席后走 1 次 DSH 原生原子条件写 + 进程内有界回执缓存（不反复写 4 次 `active.json`/`result.json` 也不堆积垃圾目录）；多文件联动与新增图片继续走完整 `Transactions.commit()` 回滚保护。
3. **精准消除自身保存回声与冗余 DOM 重算**：`watchPaths` 移除 `.transactions` 监听；`op: 'read'` 增加 `ifNoneMatch` 条件读取使自身保存回声零读盘、零闪烁跳过；纯拖拽保存不触发 `useViewportLayout` 全图节点重测与 `AtlasPane` 详情双帧 `rAF`。
4. **同图非阻塞交互与跨图保护分层**：同图内点节点、取消选中、关详情、点“完成”、按 `Esc` 等常规操作直接基于 `EditSession.working` 立即响应并在后台保存（空标题点“完成”直接弹提示禁止空命名）；仅在跨图离开、关闭页签与离线 HTML 导出时走 `doc.guard()` / `flush()`。
5. **消除全部死锁且最小化新交互**：复用既有 `SaveStatus` 与离开对话框，冲突态隐藏假死的“重试保存”并加固 `discardLatest()` 使其 100% 必可脱离；新增服务端 `op: 'recoverMap'`，常规中断锁在可写会话打开/保存/永久删除时**自动无损回退或收尾**（0 额外点击），仅当锁定文件本身损坏无法自动回退时才在现有错误区/诊断行给出 1 个确认按钮“解除异常锁定（保留当前磁盘内容）”。

详细技术调研、数据与状态机设计、接口契约与验证清单见 [research.md](research.md)、[data-model.md](data-model.md)、[contracts/save-and-recovery.md](contracts/save-and-recovery.md) 和 [quickstart.md](quickstart.md)。

## Technical Context

**Language/Version**: TypeScript（开发环境 `typescript ^6.0.3`）、Node.js >= 24.9.0，沿用现有 ES Module 构建（`scripts/build.mjs`）。

**Primary Dependencies**: 宿主 React 18、DSH `v0.2.2-rc.3` 官方契约包（`@deepseek-ai/cordis`、`@deepseek-ai/dsh-fs`、`@deepseek-ai/dsh-api-workspace-files`、`@deepseek-ai/dsh-typert-protocol`、`@deepseek-ai/dsh-sandbox-policy`、`@deepseek-ai/dsh-client-ui-slots`）、`zod`、`marked`、`@codemirror/*`；**零新增运行时或构建依赖**。

**Storage**: 完整保留既有工作区文件存储格式（`dsh-knowledge-maps/<mapId>/map.json`、`layout.json`、`notes/<nodeId>.md`、`assets/*.image.json`、`library.json` 与 `.transactions/`）；新增进程内有界 LRU 快照校验缓存（上限 16 图，仅轻量元信息不含 base64 图片）与单文件内存回执表（上限 256 条）。

**Testing**: 沿用仓库既有 Node 内置 `node:test`（`npm.cmd run verify:layer1` 执行构建与单元测试/集成故障注入测试）；界面流畅度、弹窗与恢复交互的真机体感验证交由用户人工验收（或仅在用户明确指令时触发两层 E2E 流程）。

**Target Platform**: DSH `v0.2.2-rc.3` 桌面原生侧栏（重点验证 Windows 11 NTFS 下 `dsh-fs-local` 原子写与 `realpath` 性能，同时兼容 macOS/Linux）；全图离线 HTML 保持只读。

**Project Type**: 既有单仓库双端插件（Host Server + Client UI + Shared 校验/工具层）。

**Performance Goals**: 40~60 节点导图单次节点拖拽或局部编辑保存中位耗时 < 300ms（较现状降幅 ≥ 85%）；同图内点击与切换 100% < 100ms 即时响应；连续 50 次操作耗时增幅 ≤ 20% 且不产生线性增长的 `.transactions/<uuid>/` 残留目录。

**Constraints**: 严格遵守 DSH 官方 `ctx.fs` / `ctx.workspaceFiles` 条件写入契约；所有路径校验维持既有工作区与地图边界隔离；冲突严禁静默覆盖；多文件联动变更严禁退化为顺序覆写；不改动 6 个 AI 导图工具参数与内嵌 `/mindmap` skill。

**Scale/Scope**: 覆盖 `EditSession`、`useMapDocument`、`useViewportLayout`、`AtlasPane`、`SaveStatus`、`NoteInspector`、`MapLibrary`、`useLibraryCatalog`、`host-adapter`、`map-files`、`edit-service`、`map-service`、`purge-map`、`watch-map`、`transaction` 及新增 `recover-map`；不扩展新的 AI 工具、不改存储 schema 版本、不改画布视觉样式。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

### 宪章核对（Phase 0 研究前 & Phase 1 设计后复核）

| 宪章原则 | 核对结论 | 设计依据与约束说明 |
| --- | --- | --- |
| **I. 内容生成与界面实现职责分离** | **通过（设计前后均通过）** | AI 侧 6 个工具、`src/server/prompts/SKILL.md` 及轻量 DSL 工作流完全不动；所有布局保存优化与异常恢复逻辑均在插件侧完成。 |
| **II. 独立数据与稳定身份** | **通过（设计前后均通过）** | `map.json`、`layout.json`、`notes/*.md`、`assets/` 与 `library.json` 格式零变更；损坏数据不静默修复写回。 |
| **III. 用户控制发送与修改保护** | **通过（设计前后均通过）** | 不触及对话发送；版本冲突绝不静默覆盖；多文件变更完整保留 `Transactions` 校验、原子提交与失败回退；单文件变更基于 DSH 原生原子条件写（`replaceIfVersion` / `createIfAbsent`）+ 并发版本复核；自动恢复优先 + 损坏锁定受控解锁闭环落实失败恢复能力。 |
| **IV. 官方契约与最小实现** | **通过（设计前后均通过）** | 仅复用已核实的 DSH `v0.2.2-rc.3` 官方 API（`ctx.fs`、`ctx.workspaceFiles`、`TypertRemoteService`），无新增外部依赖、无多余新按钮与合并引擎，严格保持最小实现。 |
| **V. 一致呈现与可验证交付** | **通过（设计前后均通过）** | 不改动 HTML v17 视觉规范与 0.5 秒子图过渡动画；`quickstart.md` 明确区分 Layer 1 自动化故障注入验证与桌面真机人工验收边界。 |

### 与存储契约及提示词文档一致性核对

- **[docs/mindmap-storage-format.md](../../docs/mindmap-storage-format.md)**：**一致**。正式文件职责、路径边界、指纹计算规则与 `.transactions/` 定位全部保持不变。
- **[docs/mindmap-authoring-prompts.md](../../docs/mindmap-authoring-prompts.md)** 与 `src/server/prompts/SKILL.md`：**一致，无需修改**。

## Project Structure

### Documentation (this feature)

```text
specs/016-fast-resilient-save/
├── spec.md                              # 功能规范
├── plan.md                              # 本文件（技术实现规划）
├── research.md                          # Phase 0 瓶颈根因剖析与 5 项关键技术决策
├── data-model.md                        # Phase 1 进程内缓存、保存状态机与恢复结果模型
├── quickstart.md                        # Phase 1 自动化故障注入与真机人工验收指南
├── contracts/
│   └── save-and-recovery.md             # Phase 1 服务端 RPC 与客户端交互/恢复契约
├── checklists/
│   └── requirements.md                  # 规范质量校验清单
└── tasks.md                             # Phase 2 任务清单
```

### Source Code (repository root)

```text
src/
├── shared/
│   └── map-types.ts                     # 新增 RecoverMapOutcome / RecoverMapResult / ConditionalReadResult 类型
├── server/
│   ├── map-files.ts                     # boundary 请求级目录缓存、readSnapshot 并发读与轻量 verify 复核、返回文件 identities
│   ├── edit-service.ts                  # 已验快照缓存、单文件快速路径 + 内存回执、多文件事务去冗余全图重读、增量指纹计算
│   ├── recover-map.ts                   # [新增] 自动无损安全恢复（回退/收尾/清孤立锁）与损坏锁定受控解锁服务
│   ├── purge-map.ts                     # 遇未完结锁自动先跑一次安全无损恢复，消除回收站删除死锁
│   ├── map-service.ts                   # 接入 op: 'recoverMap'、op: 'read' 的 ifNoneMatch 条件返回、缓存淘汰联动
│   ├── transaction.ts                   # 避免 commit 前重复 replay、暴露清晰的恢复失败诊断信息
│   └── watch-map.ts                     # 移除 .transactions 目录监听，减少自身保存触发事件
├── client/
│   ├── host-adapter.ts                  # 新增 readIfChanged / recoverMap
│   ├── edit-session.ts                  # 记录 errorCode、修复 failed 重试、加固 discardLatest() 必可逃生、遇 recovery_required 自动尝试 safe 恢复
│   ├── AtlasPane.tsx                    # 同图点击去 doc.guard 阻塞、跨图保留离开保护、冲突隐藏无效重试、损坏锁定区给 1 个解锁按钮、详情 rAF 去 fingerprint
│   ├── hooks/
│   │   ├── useMapDocument.ts            # watch 回调走 readIfChanged（零闪烁跳过自身回声）、读取遇锁自动尝试 safe 恢复并暴露 forceUnlock
│   │   ├── useViewportLayout.ts         # 节点测量依赖去纯坐标 fingerprint，避免拖拽保存后重测全图
│   │   └── useLibraryCatalog.ts         # 暴露目录级 recoverMap 动作（用于诊断列表损坏锁定项解锁）
│   └── components/
│       ├── SaveStatus.tsx               # 复用既有弹层按 (status, errorCode) 隐藏假死重试、支持 readonly 重新读取与损坏锁单按钮解锁
│       ├── NoteInspector.tsx            # “完成”按钮非阻塞退出编辑态；空标题直接弹提示禁止空命名并留在编辑态
│       └── MapLibrary.tsx               # diagnostics 的 recovery_required 项行内提供单个“恢复/解锁”按钮

tests/
└── integration/
    ├── atlas-tools-internal.test.ts     # 扩充单文件快速路径计数、内存回执、在途拖拽 Undo、多文件回滚与 50 次稳态测试
    ├── transaction.test.ts              # 扩充 recoverMap（自动回退/收尾/孤立锁/损坏降级 + force_unlock）与 purgeMap 自动解锁测试
    ├── map-files.test.ts                # 扩充并发 readSnapshot、轻量 verify 复核与 ifNoneMatch 条件读取测试
    ├── refresh.test.ts                  # 扩充自身保存回声跳过与外部修改穿透刷新测试
    └── dom.test.ts                      # 扩充同图非阻塞点击、零弹窗死循环、空标题禁空提示、SaveStatus 按钮契约与损坏锁单按钮解锁测试
```

**Structure Decision**: 延续现有 `src/server/` + `src/client/` + `src/shared/` + `tests/integration/` 单仓库双端插件结构，仅新增 1 个高内聚服务端恢复模块 `src/server/recover-map.ts`，不新增前端复杂合并模块或冗余按钮组件。

## Complexity Tracking

本方案无任何宪章原则违例，无需豁免项。
