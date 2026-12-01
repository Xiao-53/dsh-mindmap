---

description: "017 新版导图生成 Skill 分级约束与工具层确定性软告警闭环的可执行任务清单"
---

# Tasks: 新版导图生成 Skill 分级约束与工具层确定性软告警闭环

**Input**: Design documents from `/specs/017-skill-constraint-sensors/`  
**Prerequisites**: [plan.md](./plan.md), [spec.md](./spec.md), [research.md](./research.md), [data-model.md](./data-model.md), [contracts/](./contracts/), [quickstart.md](./quickstart.md)

**Tests**: 规范 `FR-013` 明确要求自动化测试覆盖（新版 Skill 契约门禁、全部 9 项软告警正反例、增量范围、排序截断与双通路一致），因此每个用户故事均包含对应测试任务。

**Organization**: 任务按 `spec.md` 中的 5 个用户故事（US1–US5）按优先级分组，保证每个增量都可独立实现与验证。

## Format: `[ID] [P?] [Story] Description`

- **[P]**: 可并行执行（涉及不同文件且无未完成前置依赖）
- **[Story]**: 所属用户故事（`[US1]`–`[US5]`）；Setup、Foundational、Polish 阶段不带故事标签
- 所有任务均标明精确的仓库文件路径与不可自行裁量的核心数值/契约约束

## Path Conventions

- 共享纯函数质量引擎：`src/shared/map-quality.ts`
- Skill 提示词与注册：`src/server/prompts/SKILL.md`、`src/server/prompts/authoring.ts`
- 工具层软告警装配：`src/server/tools/warnings.ts`、`src/server/tools/engine.ts`
- 离线评测与验收文档：`scripts/eval-mindmap.mjs`、`docs/validation/017-skill-eval-rubric.md`
- 单元与集成测试：`tests/shared/map-quality.test.ts`、`tests/integration/host-contract.test.ts`、`tests/integration/atlas-tools-internal.test.ts`、`tests/integration/mcp-server.test.ts`

---

## Phase 1: Setup（基线核对）

**Purpose**: 在修改任何源码前确认既有构建、类型检查与全量测试基线健康

- [ ] T001 运行既有 `npm.cmd run typecheck` 与 `npm.cmd test` 验证基线通过，核对 `src/server/prompts/SKILL.md`、`src/server/tools/engine.ts` 与 `tests/integration/host-contract.test.ts` 当前状态

---

## Phase 2: Foundational（共享纯函数质量底座与作用域骨架）

**Purpose**: 建立所有软告警传感器与离线体检脚本共享的类型、视觉宽度度量、优先级排序截断器与增量作用域上下文

**⚠️ CRITICAL**: US2、US3 与 US5 均依赖本阶段提供的共享类型与基础算法，须优先完成

- [ ] T002 在 `src/shared/map-quality.ts` 中定义 `WarningSeverity`（`'P0' | 'P1' | 'P2'`）、9 项 `AtlasWarningCode` 联合类型、`AtlasWarning`（`code`/`severity`/`scope`/`message`/`fixHint`）、`WarningReport`（`warnings` + 可选 `warningsTruncated`）与 `WarningInspectionContext`（`mode: 'create' | 'structural' | 'notes_only' | 'insert_note'` 与 5 组触及集合）
- [ ] T003 在 `src/shared/map-quality.ts` 中实现 `visualCharWidth(text: string): number`（折叠 Markdown 链接 `[label](url)`、剥离加粗/斜体/删除线/行内代码标记、归一化 `$...$`/`\(...\)` 中 `\frac`/`\sqrt`/`\left`/`\right`/`\text` 及常见 LaTeX 命令与 `{}`/`^`/`_`，按 CJK 与全角字符 `1.0`、ASCII 与半角 `0.5`、连续空白折叠 `0.5` 计算视觉等效宽度）
- [ ] T004 在 `src/shared/map-quality.ts` 中实现 `finalizeWarnings(raw: AtlasWarning[], maxWarnings = 12): WarningReport`（按 `(code, scope)` 去重、按 `P0 → P1 → P2` 稳定排序、超 `12` 条时保留全部 `P0` 并按序截取其余低优先级告警至上限 `12`，若 `P0` 超过 `12` 条则全部保留，计算正整数 `warningsTruncated`，无截断时省略 `warningsTruncated`）
- [ ] T005 [P] 在 `src/server/tools/warnings.ts` 中实现 `buildInspectionContext(...)` 辅助函数，从 `AtlasToolEngine` 的调用模式与 `computedChanges` 精确推导 `touchedNodeIds`、`touchedNoteNodeIds`、`touchedViewIds`、`touchedGroupKeys`（`${viewId}/${groupId}`）、`touchedRelationIds`、`previousNotesEmpty` 与 `notesUpdateCount`

**Checkpoint**: 共享类型、视觉宽度度量、去重排序截断与增量作用域推导就绪，可进入各用户故事实现

---

## Phase 3: User Story 1 - 稳定达标且因材施教的首轮思维导图生成 (Priority: P1) 🎯 MVP

**Goal**: 重构 `src/server/prompts/SKILL.md`，落地三层自由度分级约束、四组张力显式裁决、6 类可混搭题材原型积木、6 项引擎物理对齐启发式、5 色继承 × 14 图标语义、正文三级梯度、`dsh-plot` 二分触发边界、3 组正反微对照、规范公式示例以及 `P0`/`P1`/`P2` 软告警分级处置规则，同时保留全部既有安全边界。

**Independent Test**: 运行 `tests/integration/host-contract.test.ts` 验证新版 `SKILL.md` frontmatter、全部核心规范不变量、完整双视图 DSL 示例可被 `parseAtlasDsl` 解析且示例中所有行内 LaTeX 均通过 `mathMarkup(..., false)` 校验。

### Implementation & Tests for User Story 1

- [ ] T006 [US1] 按 `specs/017-skill-constraint-sensors/contracts/skill-authoring-contract.md` 重写 `src/server/prompts/SKILL.md`：前置 §1 任务快速路由、§2 六类内容自适应原型积木、§3 四选一落位与引擎物理不变量、§4 五色继承/14 图标/行内 LaTeX/正文 L1–L3/`dsh-plot` 二分边界、§5 三组正反微对照；后置 §6 DSL 语法速查与双视图完整示例、§7 局部修改/安全边界与软告警分级处置（`P0` 立刻轻量自修最多 1 轮、`P1`/`P2` 按需优化并尊重用户显式例外）、§8 六项提交前自检与交付反馈；完整还原全部 `$…$`/`\(…\)`/`$$…$$` 公式，并保留“不假设模型知道侧栏当前打开或选中对象”“已有子图优先扩展”“保存后插件自动刷新打开目标图”三条既有微边界
- [ ] T007 [US1] 更新 `tests/integration/host-contract.test.ts` 中 `/mindmap` 契约测试：断言新版 8 节核心不变量（含题材积木、反套壳、4 组张力裁决、236px/91px 物理启发式、`P0` 自修与 `P1`/`P2` 分级处置、全部既有安全边界）、示例 DSL 可被 `parseAtlasDsl` 解析为 2 个视图，且遍历解析出的所有节点 `title` 与 `summary` 行内公式均通过 `mathMarkup(tex, false) !== null` 校验

**Checkpoint**: User Story 1（MVP）可独立通过契约与示例公式校验

---

## Phase 4: User Story 2 - 静默故障拦截与结构失衡的非阻塞确定性软告警反馈 (Priority: P1)

**Goal**: 实现 2 项 P0 静默故障传感器（`indented_dsh_plot`、`invalid_katex_syntax`）与 4 项 P1 结构/拓扑传感器（`view_node_overflow`、`shallow_subgraph`、`group_density_extreme`、`zero_edge_or_spaghetti`），接入 `atlas_create`、`atlas_preview`、`atlas_apply` 的非阻塞返回负载并保证合规导图零多余字段与幂等重放一致。

**Independent Test**: 分别在 `tests/shared/map-quality.test.ts` 与 `tests/integration/atlas-tools-internal.test.ts` 中构造缩进 `dsh-plot`、无效公式、超 20/25 节点视图、1–2 节点浅子图、8+ 节点分组 / 3+ 单卡组 / 6+ 未分组、零连线视图 / 高密度 / 度数 `>= 6` 节点以及完全合规导图，验证非阻塞成功返回、`warnings` 内容准确、合规图省略 `warnings` 且同 `operationId` 重放返回一致。

### Implementation for User Story 2

- [ ] T008 [US2] 在 `src/shared/map-quality.ts` 中实现 `findIndentedDshPlots(markdown: string)` 围栏状态机（跳过顶层外层非 `dsh-plot` 代码围栏 ```` ``` ````/`~~~` 内所有行，对比非外层代码块中候选 `dsh-plot` 围栏数与 `notePlots(markdown).length`）以检出 `indented_dsh_plot`（`P0`，`scope: node:<nodeId>`）
- [ ] T009 [US2] 在 `src/shared/map-quality.ts` 中复用 `inlineFormulaSpans`、`lexNote`、`isFormula` 与 `mathMarkup` 实现 `findInvalidKatexInInline(text: string)` 与 `findInvalidKatexInNote(markdown: string)`，检出 `invalid_katex_syntax`（`P0`，`scope: node:<nodeId>`，`message` 附截断至 60 字符的出错片段，`fixHint` 提示标题含绝对值/范数时改用 `\lvert`/`\lVert`/`\mid`）
- [ ] T010 [US2] 在 `src/shared/map-quality.ts` 中实现 4 项 P1 结构与拓扑传感器：`view_node_overflow`（`occurrences.length > 20`，`> 25` 追加 Sifting 寻优降级提示）、`shallow_subgraph`（非根视图 `occurrences.length <= 2`）、`group_density_extreme`（单组 `>= 8` 节点，或单视图 `>= 3` 个单卡分组，或视图未分组节点 `>= 6`）、`zero_edge_or_spaghetti`（`V >= 5 && E === 0`，或 `V >= 4 && E / V > 2.2`，或视图内单节点总度数 `>= 6`）
- [ ] T011 [US2] 在 `src/server/tools/warnings.ts` 中实现 `collectToolWarnings(map, notes, context)`，按增量作用域调度 P0/P1 检测并调用 `finalizeWarnings` 输出 `WarningReport`
- [ ] T012 [US2] 在 `src/server/tools/engine.ts` 的 `atlas_create`、`atlas_preview`、`atlas_apply` 成功/预览返回路径接入 `collectToolWarnings`：仅当 `warnings.length > 0` 时附着 `warnings`（以及存在截断时的 `warningsTruncated`）；在 `tx.commit` 前写入 `result` 以确保幂等重放一致；`noChange: true` 时不附加 `warnings`

### Tests for User Story 2

- [ ] T013 [P] [US2] 创建 `tests/shared/map-quality.test.ts`，覆盖 `indented_dsh_plot`（列表缩进、引用块内正例 + 外层代码块演示反例）、`invalid_katex_syntax`（标题/摘要/正文行内与块级无效公式正例 + 合法公式反例）、4 项 P1 传感器全部阈值边界以及 `finalizeWarnings` 去重、`P0 → P1 → P2` 排序与 `12` 条上限截断（`P0` 优先全保留 + `warningsTruncated`）单元测试
- [ ] T014 [P] [US2] 在 `tests/integration/atlas-tools-internal.test.ts` 中新增工具层集成测试：验证 `atlas_create`、`atlas_preview`、`atlas_apply` 在触发 P0/P1 告警时仍非阻塞成功并返回预期 `warnings`，合规导图不含 `warnings` 键，且同 `operationId` 幂等重放返回一致的 `warnings`

**Checkpoint**: User Story 2 的 P0/P1 确定性反馈闭环在工具层完整生效且可独立回归测试

---

## Phase 5: User Story 3 - 卡片文案均衡、短边标签与父节点总览的防误报细粒度告警 (Priority: P2)

**Goal**: 实现 3 项 P2 传感器（`edge_label_likely_truncated`、`card_text_imbalance`、`subgraph_parent_missing_note`）并完善全套防误报护栏（两步建图第一步豁免 + 第二步批量正文遗漏兜底、历史旧图局部更新增量收敛、视觉等效宽度防公式卡片误报）。

**Independent Test**: 通过单元测试与工具集成测试分别验证两步建图第一步零缺正文误报、第二步遗漏父节点正文准确告警、含长公式源码但视觉紧凑的卡片零误报、同组摘要极差超 50 汉字告警、短边标签超 7 汉字宽告警，以及历史旧图单节点正文/定点插入不对未触及历史问题刷屏。

### Implementation for User Story 3

- [ ] T015 [US3] 在 `src/shared/map-quality.ts` 中实现 3 项 P2 传感器：`edge_label_likely_truncated`（非空 `relation.label` 的 `visualCharWidth(label) > 7`，`scope: relation:<relationId>`）、`card_text_imbalance`（`visualCharWidth(title) > 16` 或 `visualCharWidth(summary) > 75` 时 `scope: node:<nodeId>`；同组 `>= 2` 张卡摘要视觉宽度 `max - min > 50` 时 `scope: group:<viewId>/<groupId>`）与 `subgraph_parent_missing_note`（含 `childViewId` 且 `!node.notePath`，`scope: node:<nodeId>`）
- [ ] T016 [US3] 在 `src/server/tools/warnings.ts` 中补齐 P2 调度与精确防误报护栏：`create` 无 `notesDir` 时豁免 `subgraph_parent_missing_note`；`notes_only` 首批批量正文（`previousNotesEmpty || notesUpdateCount >= 2`）检查全图带子图父节点以兜底两步建图第二步遗漏；单节点微调/`removeNoteIds` 仅查触及节点；`notes_only` 与 `insert_note` 不运行 P1 结构与 P2 卡片/边标签检测；`structural` 仅检查触及视图/分组/节点/连线

### Tests for User Story 3

- [ ] T017 [P] [US3] 在 `tests/shared/map-quality.test.ts` 中补充 `visualCharWidth`（中英混排与复杂 LaTeX 公式不误判）及 3 项 P2 传感器的正例与反例单元测试
- [ ] T018 [P] [US3] 在 `tests/integration/atlas-tools-internal.test.ts` 中补充防误报集成测试：两步建图第一步（仅 `dsl`）零 `subgraph_parent_missing_note` 告警 → 第二步提交 `notesDir` 漏掉带子图父节点时准确告警；历史旧图存在存量缺陷时，局部单节点正文修改或 `insertNote` 定点插入不对其余未触及节点与历史结构刷屏告警；超大导图触发 `> 12` 条告警时按 `P0 → P1 → P2` 截断并正确返回 `warningsTruncated`

**Checkpoint**: 全部 9 项 P0/P1/P2 软告警与防误报护栏均已生效并验证通过

---

## Phase 6: User Story 4 - 宿主自主发现可见性与外部协作通路同源一致 (Priority: P2)

**Goal**: 锁定 DSH 宿主 500 字符目录截断内的描述可见性门禁（`<= 450` 字符、核心题材位于前 220 字符内），并验证外部 stdio MCP 通路同时透传新版 `externalMindmapInstructions` 与工具层 `warnings` 负载。

**Independent Test**: 运行 `tests/integration/host-contract.test.ts` 与 `tests/integration/mcp-server.test.ts`，验证 `description` 长度与前置关键词门禁、DSH 与 MCP 正文除首段开篇外 100% 字符一致、以及 MCP `tools/call` 透传 `warnings` / 零告警省略行为。

### Implementation & Tests for User Story 4

- [ ] T019 [US4] 核对 `src/server/prompts/authoring.ts` 中 `parseSkillMarkdown` 与 `externalMindmapInstructions` 首段替换逻辑与新版 `src/server/prompts/SKILL.md` 的衔接（确认开篇为单段落后紧接 `\n\n## 1. `，无需多余改造或仅做必要细节校准）
- [ ] T020 [P] [US4] 在 `tests/integration/host-contract.test.ts` 中新增 DSH 宿主发现与双通路同源门禁测试：断言 `mindmapDescription.length <= 450`、前 220 字符覆盖全部核心操作与 5 类题材、`whenToUse` 保留兼容说明，且 `externalMindmapInstructions` 在首个 `\n\n` 之后与 `mindmapAuthoring` 完全相等
- [ ] T021 [P] [US4] 在 `tests/integration/mcp-server.test.ts` 中新增 MCP 端到端集成测试：验证 `initialize.instructions` 与 `prompts/get` 暴露新版规则且 `description.length <= 450`，以及经 `tools/call` 调用 `atlas_create` / `atlas_apply` 时正确返回 `warnings` 与 `warningsTruncated`（合规调用不返回 `warnings`）

**Checkpoint**: DSH 原生插件与独立 stdio MCP 双通路 100% 同源与软告警透传验证通过

---

## Phase 7: User Story 5 - 可量化的跨题材质量收敛与反模板验收基准 (Priority: P3)

**Goal**: 在 `src/shared/map-quality.ts` 补齐 Tier 1/Tier 3 纯量化指标计算，交付无新增依赖且不打入插件产物的离线体检脚本 `scripts/eval-mindmap.mjs`，以及包含 12 题基准、Tier 2 三档盲评表与 560px 侧栏人工验收清单的文档 `docs/validation/017-skill-eval-rubric.md`。

**Independent Test**: 使用单元测试验证 Tier 1 指标与 Tier 3 7 维 Z-score 跨题材离散度及分组套壳率计算精度，并直接运行 `node --experimental-strip-types scripts/eval-mindmap.mjs` 扫描测试导图目录验证终端汇总与 `--json` 输出正常。

### Implementation & Tests for User Story 5

- [ ] T022 [US5] 在 `src/shared/map-quality.ts` 中实现 `computeTier1Metrics(map, notes): Tier1MapMetrics` 与 `computeTier3BatchReport(entries): Tier3BatchReport`（7 维拓扑特征向量：`viewGroupCount`、`avgGroupNodeCount`、`dependencyRatio`、`supplementRatio`、`maxSubgraphDepth`、`crossViewReuseRatio`、`plotCoverageRatio`，Z-score 标准化跨图平均成对欧氏距离，以及分组标题泛化壳词命中率 `boilerplateHeadingRate`）
- [ ] T023 [P] [US5] 创建零新增依赖离线体检脚本 `scripts/eval-mindmap.mjs`：支持传入 1 个或多个落盘导图目录（含 `map.json` 与 `notes/*.md`）或工作区根目录、可选 `--json` 参数，复用 `src/shared/map-quality.ts` 输出单图 Tier 1 指标与软告警、多图批次 Tier 3 套壳率与跨题材拓扑离散度
- [ ] T024 [P] [US5] 创建 `docs/validation/017-skill-eval-rubric.md`：整理 T01–T12 十二道分层评测题（覆盖 6 类题材、长度梯度、局部演进、删除保护、定点插入与克制负例）、Tier 1 确定性门槛表、Tier 2 跨模型双序盲评 0/1/2 量表与 DSH 560px 窄侧栏人工复核清单、Tier 3 反模板门禁及 `eval-mindmap.mjs` 使用说明
- [ ] T025 [US5] 在 `tests/shared/map-quality.test.ts` 中补充 `computeTier1Metrics`、`computeTier3BatchReport`（区分高离散度跨题材组合与低离散度套壳模板组合）及 `scripts/eval-mindmap.mjs --json` CLI 运行结果测试

**Checkpoint**: 离线量化体检脚本、指标单测与 12 题人工/盲评验收文档全部交付就绪

---

## Phase 8: Polish & Cross-Cutting Concerns（文档同步、全量验证与产物隔离核对）

**Purpose**: 收口跨模块文档、执行全量校验、核对预览包构建产物隔离

- [ ] T026 [P] 核对并按需同步 `docs/mindmap-authoring-prompts.md` 与 `docs/validation/release-status.md`，使随仓文档与 017 新版 Skill 约束、软告警契约及未验证人工验收边界保持一致
- [ ] T027 运行全量 `npm.cmd run typecheck`、`npm.cmd run build`、`npm.cmd test` 及 `specs/017-skill-constraint-sensors/quickstart.md` 中的离线体检脚本演练，确认全部通过且零回归
- [ ] T028 按仓库预览包打包约定同步 `package.json` 与 `package-lock.json` 下一个 `0.4.8-preview.n` 版本号，运行 `npm.cmd run pack:plugin` 生成预览包并核对 `.tgz` 仅包含 `package.json` `files` 白名单内容（不包含 `scripts/eval-mindmap.mjs` 与 `docs/validation/`）

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 (Setup)**: 无前置依赖，先确认基线全绿
- **Phase 2 (Foundational)**: 依赖 Phase 1；阻塞 US2、US3、US5（US1 仅改 Skill 文档，可与 Phase 2 并行，但建议先完成 Phase 2 保持顺序清晰）
- **Phase 3 (US1, P1 🎯 MVP)**: 依赖 Phase 1；独立交付新版 `SKILL.md` 与契约测试
- **Phase 4 (US2, P1)**: 依赖 Phase 2；实现 P0/P1 传感器并挂载到 `engine.ts`
- **Phase 5 (US3, P2)**: 依赖 Phase 4（复用 `warnings.ts` 与 `engine.ts` 接入点）
- **Phase 6 (US4, P2)**: 依赖 Phase 3 与 Phase 4（同时验证新版 Skill 双通路与 MCP `warnings` 透传）
- **Phase 7 (US5, P3)**: 依赖 Phase 2、Phase 4、Phase 5（复用完整 9 项软告警与视觉宽度函数计算 Tier 1/Tier 3）
- **Phase 8 (Polish)**: 依赖 Phase 3–Phase 7 全部完成

### Parallel Opportunities

- **Phase 2**: T005（`src/server/tools/warnings.ts` 作用域骨架）可与 T002–T004（`src/shared/map-quality.ts`）协调并行
- **Phase 4 Tests**: T013（`tests/shared/map-quality.test.ts`）与 T014（`tests/integration/atlas-tools-internal.test.ts`）操作不同文件，可并行编写
- **Phase 5 Tests**: T017 与 T018 操作不同测试文件，可并行编写
- **Phase 6 Tests**: T020（`host-contract.test.ts`）与 T021（`mcp-server.test.ts`）可并行编写
- **Phase 7 Artifacts**: T023（`scripts/eval-mindmap.mjs`）与 T024（`docs/validation/017-skill-eval-rubric.md`）可并行编写

---

## Parallel Example: User Story 2

```text
# 在 T011-T012 接入 engine.ts 后，并行补齐共享单测与工具集成测试：
Task T013: "tests/shared/map-quality.test.ts 覆盖 P0/P1 传感器与 12 条截断排序单测"
Task T014: "tests/integration/atlas-tools-internal.test.ts 覆盖工具层非阻塞 warnings 与重放一致集成测试"
```

---

## Implementation Strategy

### MVP First（User Story 1 + User Story 2）

1. 完成 Phase 1（基线核对）与 Phase 2（共享纯函数质量底座）
2. 完成 Phase 3（US1：新版 `SKILL.md` 重构与公式契约测试）
3. 完成 Phase 4（US2：P0/P1 软告警传感器与 `engine.ts` 接入）
4. **阶段校验**：运行 `npm.cmd run typecheck` 与 `npm.cmd test`，确认前馈 + P0/P1 反馈双闭环已生效

### Full Delivery（本轮澄清锁定范围）

5. 完成 Phase 5（US3：P2 传感器与完整防误报收口）
6. 完成 Phase 6（US4：宿主 450 字符门禁与 MCP 双通路透传验证）
7. 完成 Phase 7（US5：Tier 1/Tier 3 离线体检脚本与 12 题评测文档）
8. 完成 Phase 8（文档同步、全量测试构建、预览包打包与产物白名单核对）
