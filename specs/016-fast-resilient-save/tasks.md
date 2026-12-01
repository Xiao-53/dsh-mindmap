---

description: "导图高速无感保存与异常可恢复保障（016-fast-resilient-save）可执行任务清单"
---

# Tasks: 导图高速无感保存与异常可恢复保障

**Input**: Design documents from `/specs/016-fast-resilient-save/`

**Prerequisites**: `plan.md`（必需）、`spec.md`（必需）、`research.md`、`data-model.md`、`contracts/save-and-recovery.md`、`quickstart.md`

**Tests**: 本特性涉及服务端并发缓存、单/多文件分层提交与异常恢复故障注入，按 `plan.md` 与 `quickstart.md` 纳入 Layer 1 Node 集成/故障注入测试任务；真机桌面端交互体感验收单列在收尾阶段交由人工确认。

**Organization**: 任务按用户故事（US1 → US2 → US3 → US4）与依赖顺序分阶段组织，每个故事均可独立实现与验收。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 可并行执行（涉及不同文件，不依赖未完成前置任务）
- **[Story]**: 所属用户故事标识（`[US1]`、`[US2]`、`[US3]`、`[US4]`）
- 每项任务均标明精确源码或测试文件路径与关键数据/契约约束

## Path Conventions

- 单仓库双端插件：`src/shared/`、`src/server/`、`src/client/`、`tests/integration/`

---

## Phase 1: Setup（共享类型与契约定义）

**Purpose**: 补充前后端共用的恢复结果与条件读取类型定义，避免服务端与客户端类型漂移

- [ ] T001 在 `src/shared/map-types.ts` 中新增共享类型 `RecoverMapOutcome`（枚举 `'already_clean' | 'rolled_back' | 'finalized' | 'unlocked' | 'manual_unlock_required'`）、`RecoverMapResult`（含 `outcome`、`message`、可选 `snapshot`、`affectedPaths`、`canForceUnlock`、`purgePending`）以及 `ConditionalReadResult`（`{ notModified: true; fingerprint: string } | { notModified: false; snapshot: MapSnapshot }`）

---

## Phase 2: Foundational（服务端 I/O 基础提速与有界缓存设施）

**Purpose**: 消除全图保存/读取的底层重复系统调用与双读瓶颈，建立进程内有界已验快照缓存与单文件内存回执表

**⚠️ CRITICAL**: 所有用户故事均依赖本阶段完成

- [ ] T002 在 `src/server/map-files.ts` 中重构 `createHostFiles` 的 `boundary()` 实现：移除未读取的死代码 `targets` Map，对单次请求生命周期内的固定锚点目录（`workspaceRoot`、`DATA_ROOT`、`mapDir`、`assetsDir`）做 Promise 级缓存，仍对每个目标文件执行真实路径解析与边界包含校验
- [ ] T003 在 `src/server/map-files.ts` 中优化 `readSnapshot()`（依赖 T002）：将节点 Markdown 与本地图片读取改为有界并发（并发度 `8`，保持 `files` 与 `diagnostics` 顺序确定性）；复核阶段当 `port.verify` 存在时对全部已读文件采用并发轻量 `port.verify` 核对 `version` 与 `identity`（`port.verify` 缺席时保留原有完整复读回退）；新增导出辅助函数 `readSnapshotWithMeta()` 返回 `{ snapshot, identities, layoutAbsent }` 供缓存复用
- [ ] T004 [P] 在 `src/server/edit-service.ts` 中修复 `overlayFiles()` 保留非叠加文件的 `verify` 方法（叠加文件返回 `{ version: 'candidate', identity: path }`），并在 `src/server/transaction.ts` 中为 `Transactions.commit()` 增加跳过重复 `replay()` 选项以及在 `recover()` 失败时附带受影响相对路径列表（`affectedPaths`）的结构化信息
- [ ] T005 在 `src/server/edit-service.ts` 中实现进程内两项有界 LRU 缓存及淘汰联动函数（依赖 T003）：`VerifiedSnapshotEntry`（LRU 上限 `16` 图，键 `${workspaceComparisonKey(workspaceRoot)}\0${mapId}`，仅存 `omitResources: true` 轻量快照、`identities` 与 `layoutAbsent`，复用前必须并发 `port.verify` 逐一验证全部 `files` 的 `version`+`identity` 且确认 `.transactions/active.json`、`.transactions/purge.json` 及 `layoutAbsent` 时的 `layout.json` 缺席）与 `MemoryReceiptEntry`（LRU 上限 `256` 条，键 `${workspaceComparisonKey(workspaceRoot)}\0${mapId}\0${operationId}`，含 `requestDigest`、`committedFingerprint`、`createdAt`）；导出 `evictMapCaches(workspaceRoot, mapId)` 并在 `src/server/map-service.ts` 的 `purge`、`rename`、`cleanupCreate`、`cleanupOrphanAssets`、`migrateLegacy` 与写失败分支中调用

**Checkpoint**: 服务端基础并发读校验与有界缓存就绪，可推进各用户故事

---

## Phase 3: User Story 1 - 几乎无感的后台快速保存（拖拽与编辑不卡顿、不阻塞） (Priority: P1) 🎯 MVP

**Goal**: 将 40~60 节点导图的单次拖拽与正文编辑保存从秒级降至 300ms 内，消除自身保存回声与多余重测，并让同图内点击/关闭详情/点“完成”全部零阻塞即时响应

**Independent Test**: 在 40+ 节点（含子图与图片）导图上连续拖动 5 个节点并立刻点击其他节点/空白画布、编辑正文后立刻点“完成”切节点；验证图内点击 < 100ms 即时响应、单文件保存仅写盘 1 次且不触发二次全图重载、刷新后全部坐标与正文无损保留

### Implementation for User Story 1

- [ ] T006 [US1] 在 `src/server/edit-service.ts` 中重构 `commitEdit()` 与 `editStatus()`（依赖 T004、T005）：优先命中 `VerifiedSnapshotEntry` 经并发 `port.verify` 验证后复用基线快照；移除第 2~5 遍冗余全图 `readSnapshot`，改为在内存基于 `snapshot` 校验候选并增量计算新 `files` 与 `committedFingerprint`；实现单文件快速路径（当 `mutations.length === 1`、目标非 `assets/*.image.json` 且为纯 `layout.json` 或更新既有 `notes/<id>.md` 时：确认 `active.json`/`purge.json` 缺席 → 执行单次 `txPort.put` 条件写 → 并发 `port.verify` 复核未改文件 → 写入 `MemoryReceiptEntry` 与 `VerifiedSnapshotEntry` 缓存并直接返回构造好的最新 `snapshot`）；多文件事务路径同步改用并发 `port.verify` 执行 `verify`/`finalize` 并去掉重复 `tx.replay()`；`editStatus()` 在查磁盘 `active.json` 与 `result.json` 未命中时回查 `MemoryReceiptEntry`（`requestDigest` 不符仍抛 `operation_conflict`）
- [ ] T007 [P] [US1] 在 `src/server/watch-map.ts` 中将 `${base}/.transactions` 从 `watchPaths()` 移除，并在 `src/server/map-service.ts` 中为 `op: 'read'` 的 schema 与处理逻辑新增可选参数 `ifNoneMatch?: string`（命中 `VerifiedSnapshotEntry` 且经并发 `port.verify` 确认当前指纹等于 `ifNoneMatch` 时直接返回 `{ notModified: true, fingerprint }`）
- [ ] T008 [P] [US1] 在 `src/client/host-adapter.ts` 中新增 `readIfChanged(mapId, knownFingerprint, signal, expectedWorkspaceKey, options)` 可选方法（携带 `ifNoneMatch` 调用 `op: 'read'`），并更新 `src/client/hooks/useMapDocument.ts` 使 `host.watch` 回调优先使用 `readIfChanged`（返回 `notModified: true` 时静默跳过，不调用 `setLoading(true)` 也不触发重绘）
- [ ] T009 [US1] 在 `src/client/AtlasPane.tsx` 与 `src/client/components/NoteInspector.tsx` 中实现同图非阻塞交互与跨图保护分层：点击节点（`onSelect`）、打开详情（`onNote`）、双击进子图（`onOpen`）、点击关联胶囊（`onSelectNeighbor`）、点击空白取消选中（`onClearSelection`）、关闭详情（`onClose`）、按 `Esc`、面包屑与搜索同图跳转、点击“完成”退出编辑态均改为同步执行合法草稿 `finishInput()` + 后台 `save()` 后立即响应（不再 `await doc.guard()`）；保留 `library`、`chooseMap`、`tab.actions.close` 的 `doc.guard()` 及 `exportOfflineMap` 导出前 `flush()`；标题为空点“完成”时直接弹出明确提示禁止空命名并停留在编辑态（不新增多余按钮）；同步将 `AtlasPane.tsx` 中 `inspectorSheet` 的 `useLayoutEffect` 依赖移除 `snapshot?.fingerprint` 消除保存后双帧 `rAF` 闪烁
- [ ] T010 [P] [US1] 在 `src/client/hooks/useViewportLayout.ts` 中将隐藏节点高度测量 `useLayoutEffect` 依赖从 `snapshot?.fingerprint` 收敛为结构/卡片文本内容签名（纯布局坐标变化不触发 `measureNodes` 与重建 `ResizeObserver`）

### Tests for User Story 1

- [ ] T011 [P] [US1] 在 `tests/integration/map-files.test.ts` 与 `tests/integration/atlas-tools-internal.test.ts` 中补充 US1 集成测试：验证 40+ 节点导图上纯 `layout.json` 拖拽与纯单篇笔记更新仅执行 1 次 `writeText`（零 `active.json`/`result.json` 写入）、热缓存复用避免全量 `readBytes`、拖拽后台保存尚未结束立刻撤销（Undo）最终落盘与撤销后位置一致、`editStatus` 命中 `MemoryReceiptEntry` 与冲突拒绝、`ifNoneMatch` 命中返回 `notModified: true` 且外部改动准确穿透返回新快照

**Checkpoint**: User Story 1 独立可测——拖拽与编辑恢复近无感高速保存，同图点击零阻塞

---

## Phase 4: User Story 2 - 保存异常时提供有效处理方案，杜绝弹窗死循环与永久无法保存 (Priority: P1)

**Goal**: 彻底消灭异常态下每点一下画布反复弹窗、点击“重试保存”毫无反应以及“放弃并重载”也被卡死的故障，提供分场景且真实可执行的解决动作

**Independent Test**: 分别模拟暂时性失败后恢复可写、外部修改引发版本冲突（含目标节点被删除边界）、只读会话切换与残留 `pending` 回执不明，验证图内浏览零弹窗死循环、对应按钮均真实有效、冲突合并保留外部对无关节点的改动且“放弃并重载”100% 恢复干净可保存状态

### Implementation for User Story 2

- [ ] T012 [US2] 在 `src/client/edit-session.ts` 中增强保存健康状态机与解困能力：记录细分 `errorCode`（区分 `version_conflict`、`operation_conflict`、`workspace_changed`、`map_deleted`、`permission_denied`、`recovery_required` 等）；新增 `applyOntoLatest()`（读取最新磁盘快照，仅提取 `baseline` 到 `working`/`draft` 的改动节点详情与 `touched` 视图中调整过的节点坐标/模式，校验目标节点仍存在于最新版 `latest.map.nodes`，将净差异合并到新基线后重新提交；若目标节点已被外删则拒绝覆盖并提示先复制备份）；新增 `copyableUnsavedText()` 返回可读未保存文本；加固 `discardLatest()` 使 `resolvePending()` 任意报错不再阻断放弃，强制清空本地 `pending`/`draft`/错误态并重载最新磁盘快照（若读取报 `recovery_required` 则平滑切入 `recovery_required` 状态）
- [ ] T013 [US2] 在 `src/client/components/SaveStatus.tsx`、`src/client/hooks/useMapDocument.ts` 与 `src/client/AtlasPane.tsx` 中改造保存状态弹层与跨图离开对话框（依赖 T009、T012）：严格按 `(status, errorCode)` 渲染可执行按钮——`failed`/`permission_denied` 显示“重试保存 + 复制本地内容（有详情改动时）+ 放弃并重载”；`conflict`（`version_conflict`/`operation_conflict`）显示“应用我的修改到最新版 + 复制本地内容 + 放弃并重载”（绝不显示无效的“重试保存”）；`conflict`（`workspace_changed`/`map_deleted`）显示“复制本地内容 + 放弃并返回”；`readonly`（本地图片缺失降级）清晰说明缺失资源并提供“重新读取”按钮，不误报保存失败死锁；同时接入剪贴板复制提示通知，确保图内常规浏览零阻断弹窗

### Tests for User Story 2

- [ ] T014 [P] [US2] 在 `tests/integration/atlas-tools-internal.test.ts` 与 `tests/integration/dom.test.ts` 中补充 US2 集成测试：验证 `conflict` 态下 `applyOntoLatest()` 仅应用本次修改并完整保留外部对其他节点的新增与修改、目标节点已被外删时拒绝覆盖且可复制文本、残余 `pending` 与报错态下 `discardLatest()` 必能恢复为 `clean` 并继续保存、异常态下图内点击不弹拦截框、标题为空点“完成”弹出禁止空命名提示并留在编辑态、以及 `SaveStatus` 按场景（含 `readonly` 降级）呈现对应动作按钮

**Checkpoint**: User Story 1 与 User Story 2 均独立闭环——保存快且异常总有清晰有效的出口

---

## Phase 5: User Story 3 - 中断保存与异常锁定的安全恢复或回退（杜绝导图“彻底废掉”） (Priority: P1)

**Goal**: 为 `.transactions/active.json` 异常中断锁死提供全入口用户自救能力：优先无损自动回退/补齐收尾，极端损坏提供保护全部正式正文的二次确认受控解锁，并解除回收站永久删除遇锁死循环

**Independent Test**: 构造 4 类 `.transactions/active.json` 残留（`prepared` 未完结、`committed` 未清理、孤立 `purge` 锁、损坏 JSON / 外部叠加改动），分别从导图页错误区、`SaveStatus`、“全部导图”诊断项及回收站触发恢复与二次确认解锁，验证全部可恢复为正常打开、编辑、保存或删除状态，零场景需手动进目录删文件

### Implementation for User Story 3

- [ ] T015 [US3] 新建 `src/server/recover-map.ts` 实现 `recoverMap(ctx, scope, req, policy, signal)`（依赖 T004、T005）：支持 `mode: 'safe' | 'force_unlock'`（默认 `'safe'`）；`safe` 模式下检查 `.transactions/active.json`——缺席直接读取并返回 `outcome: 'already_clean'`；合法事务日志执行 `Transactions.recover()` 返回 `outcome: 'rolled_back'` 或 `'finalized'` 及最新 `snapshot`；孤立的 `kind: 'purge'` / `'create-cleanup'` 锁在串行队列下安全移除并返回 `outcome: 'unlocked'`（存在 `.transactions/purge.json` 时标记 `purgePending: true`）；日志损坏或外部改动冲突时绝不修改任何正式文件，返回 `outcome: 'manual_unlock_required'`、`affectedPaths`、`canForceUnlock: true`；`force_unlock` 模式仅按版本删除 `.transactions/active.json`（严禁删改 `map.json`/`layout.json`/`notes/*.md`/`assets/*`）并以 `allowResourceErrors: true` 尝试读取导图返回 `outcome: 'unlocked'` 与 `snapshot`
- [ ] T016 [US3] 在 `src/server/map-service.ts` 中注册 `op: 'recoverMap'`（纳入 `writes` 权限检查、排入 `serializeMap(${wsKey}\0${req.mapId})`、放行回收站 `deletedMapIds` 内导图仅拒绝 `purgedMapIds`、成功后调用 `evictMapCaches`），并在 `src/client/host-adapter.ts` 中新增 `recoverMap(mapId, workspaceKey, signal, mode)` 方法（依赖 T015）
- [ ] T017 [US3] 在 `src/client/edit-session.ts`、`src/client/hooks/useMapDocument.ts`、`src/client/components/SaveStatus.tsx` 与 `src/client/AtlasPane.tsx` 中打通导图页内的异常恢复交互流（依赖 T012、T013、T016）：当读取或保存遇到 `recovery_required` 时，在错误横幅、空态恢复卡片、保存状态弹层与离开对话框均展示“安全恢复导图”入口；若返回 `manual_unlock_required`，展示具体原因与 `affectedPaths` 并呈现二次确认按钮“保留当前磁盘内容并解除锁定”；解锁后自动重载快照并恢复正常编辑与保存
- [ ] T018 [P] [US3] 在 `src/client/hooks/useLibraryCatalog.ts` 与 `src/client/components/MapLibrary.tsx` 中打通导图库与回收站恢复入口（依赖 T016）：在 `listing.diagnostics` 中对 `code === 'recovery_required'` 的条目行内渲染“安全恢复”按钮（支持 `manual_unlock_required` 二次确认解锁），恢复成功后自动刷新列表；在回收站永久删除遇到 `recovery_required` 错误时展示一键先安全解锁再重试删除的明确入口

### Tests for User Story 3

- [ ] T019 [P] [US3] 在 `tests/integration/transaction.test.ts` 与 `tests/integration/dom.test.ts` 中补充 US3 故障注入与界面测试：覆盖 `recoverMap('safe')` 对 `prepared` 回退、`committed` 收尾、孤立 `purge` 锁清理、损坏/冲突日志返回 `manual_unlock_required` 且零修改正式文件；覆盖 `recoverMap('force_unlock')` 仅删 `active.json` 后恢复正常读写；覆盖回收站带锁导图先解锁再 `purgeMap` 成功；以及 `AtlasPane` 与 `MapLibrary` 行内恢复按钮与二次确认交互

**Checkpoint**: User Story 1、2、3（全部 P1）独立闭环，彻底根除“保存慢”和“导图废了”两大核心痛点

---

## Phase 6: User Story 4 - 长期高频保存下的稳态体验与数据一致性不降级 (Priority: P2)

**Goal**: 确保高频拖拽与长期使用不堆积无用目录、不出现性能劣化，且多文件原子回滚、AI 外部修改实时感知与内存边界控制均无退化

**Independent Test**: 连续执行 50 次拖拽与正文编辑后验证耗时平稳且 `.transactions/` 不随单文件操作增长；模拟标题+正文+新增图片中途失败验证完整回退；验证自身保存后紧随外部写入能被准确刷新或进入冲突解决流

### Implementation for User Story 4

- [ ] T020 [US4] 在 `src/server/edit-service.ts` 与 `src/server/map-service.ts` 中核查并补全稳态与边界清理（依赖 T006、T015）：确保所有多文件变更（≥2 文件、新增/删除笔记、新增 `assets/*.image.json`、旧格式迁移）严格走完整 `Transactions.commit()` 回滚；确保单文件高频保存零创建 `.transactions/<opId>/` 目录；在 `evictEditMemory` 联动中同步清理 `VerifiedSnapshotEntry` 与 `MemoryReceiptEntry`，保持内存有界

### Tests for User Story 4

- [ ] T021 [P] [US4] 在 `tests/integration/atlas-tools-internal.test.ts` 与 `tests/integration/refresh.test.ts` 中补充 US4 稳态与回归测试：连续执行 50 次节点拖拽与正文修改验证 `.transactions/` 子目录数不增长且后期耗时无劣化；验证多文件（标题+正文+新增图片）写入中途失败完整回退；验证自身静默保存后外部编辑器修改磁盘 `.md` 能被 `readIfChanged` 准确感知并触发刷新或冲突保护

**Checkpoint**: 全部用户故事（US1~US4）完成并通过自动化回归验证

---

## Phase 7: Polish & Cross-Cutting Concerns（全量验证、文档交接与本地打包）

**Purpose**: 全量回归构建、整理人工验收清单并按仓库约定产出预览包与本地 Git 检查点

- [ ] T022 执行全量 Layer 1 自动化构建与测试验证（`npm.cmd run verify:layer1`），确认原有及新增全部单元测试、集成故障注入测试与构建脚本 100% 通过
- [ ] T023 [P] 依据 `specs/016-fast-resilient-save/quickstart.md` 第 2 节整理本轮人工真机验收记录至 `docs/validation/`（如实区分已通过的 Layer 1 自动验证项与待用户在 DSH 桌面端人工确认的体验项）
- [ ] T024 按仓库预览包约定核查 `dist/previews/` 最大编号、同步更新 `package.json` 与 `package-lock.json` 预览版本号、执行 `npm.cmd run pack:plugin` 生成最新预览包，检查 `git status -s` 确认无无关或敏感文件并执行本地 `git commit` 保存检查点

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 (Setup)**：无前置依赖，立即开始（T001）。
- **Phase 2 (Foundational)**：依赖 Phase 1 完成，**阻塞所有用户故事**（T002 → T003 → T005；T004 可与 T002/T003 并行）。
- **Phase 3 (US1 - P1, MVP)**：依赖 Phase 2 完成；其中 T006、T007、T008、T010 涉及不同文件可高度并行，T009 依赖清晰契约后接入客户端，T011 验证服务端快速路径与条件刷新。
- **Phase 4 (US2 - P1)**：依赖 Phase 2 完成（客户端 UI 整合 T013 顺接 T009），可与 US3 服务端（T015/T016）并行推进。
- **Phase 5 (US3 - P1)**：服务端 T015 → T016 仅依赖 Phase 2，可与 US2 并行开发；客户端 T017 衔接 T012/T013/T016，T018 仅依赖 T016 可与 T017 并行。
- **Phase 6 (US4 - P2)**：依赖 US1 与 US3 服务端改动（T006、T015）完成。
- **Phase 7 (Polish)**：依赖 US1~US4 全部实现与测试完成。

### User Story Dependencies

- **US1（P1）**：仅依赖 Phase 2，独立构成可演示、可验收的极速无感保存 MVP。
- **US2（P1）**：依赖 Phase 2（与 US1 共用 `AtlasPane` 的非阻塞改造），聚焦异常状态机与可执行冲突/放弃方案。
- **US3（P1）**：服务端独立于 US1/US2，客户端复用 US2 升级后的 `SaveStatus` 与 `AtlasPane` 提示区，补全异常锁定自救闭环。
- **US4（P2）**：建立在 US1 单/多文件分层与 US3 恢复机制之上，验证长期高频稳态与多文件回滚不退化。

### Parallel Opportunities

- **Phase 2**：`T004`（`overlayFiles` / `transaction.ts`）可与 `T002`/`T003`（`map-files.ts`）并行。
- **Phase 3 (US1)**：`T007`（`watch-map.ts` + `map-service.ts`）、`T008`（`host-adapter.ts` + `useMapDocument.ts`）、`T010`（`useViewportLayout.ts`）可与 `T006`（`edit-service.ts`）并行推进。
- **Phase 4 & Phase 5 跨故事并行**：`T015`（新建 `src/server/recover-map.ts`）可与 `T012`（`src/client/edit-session.ts`）并行；`T018`（`MapLibrary.tsx` + `useLibraryCatalog.ts`）可与 `T017`（`AtlasPane.tsx` + `SaveStatus.tsx`）并行。
- **测试并行**：各故事测试任务（`T011`、`T014`、`T019`、`T021`）分布在各自独立的集成测试文件中，对应故事实现就绪后即可并行编写与运行。

---

## Parallel Example: User Story 1

```text
# Phase 2 完成后，同时推进 US1 互不冲突的 4 条任务线：
- T006 [US1]: 重构 src/server/edit-service.ts 的 commitEdit 单/多文件分层与内存回执
- T007 [P] [US1]: 调整 src/server/watch-map.ts 与 src/server/map-service.ts 的 ifNoneMatch 条件读取
- T008 [P] [US1]: 扩展 src/client/host-adapter.ts 与 src/client/hooks/useMapDocument.ts 条件刷新
- T010 [P] [US1]: 优化 src/client/hooks/useViewportLayout.ts 去除纯坐标变动时的无效全图重测
```

---

## Implementation Strategy

### MVP First（先交付 User Story 1）

1. 完成 Phase 1（`T001`）与 Phase 2（`T002`–`T005`）。
2. 完成 Phase 3（`T006`–`T011`）并运行 US1 集成测试。
3. **验证点**：确认 40+ 节点导图拖拽/编辑保存耗时降至百毫秒级且图内点击零卡顿。

### Full P1 Safety Loop（补齐 US2 + US3，彻底消除废图死锁）

4. 完成 Phase 4（`T012`–`T014`）：消除弹窗死循环、无效重试与放弃卡死，落地显式冲突合并与草稿复制。
5. 完成 Phase 5（`T015`–`T019`）：落地服务端 `recoverMap` 与全界面恢复/受控解锁入口。

### Steady-State & Delivery（US4 + Polish）

6. 完成 Phase 6（`T020`–`T021`）：补齐 50 次高频稳态与多文件回滚回归测试。
7. 完成 Phase 7（`T022`–`T024`）：全量 `verify:layer1`、验收文档整理、预览包打包与本地 Git 检查点提交。

---

## Notes

- `[P]` 任务位于不同文件且无未完成前置依赖，适合并行实施。
- 所有任务严格遵循项目宪章（不改正式存储 schema、不静默覆盖冲突、不改 AI 6 工具契约、不新增外部依赖）。
- 按仓库工作流约定，本阶段仅生成任务清单，不自动进入 `$speckit-analyze` 或 `$speckit-implement`。
