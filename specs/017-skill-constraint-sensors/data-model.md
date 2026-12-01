# Phase 1 Data Model: 新版 Skill 分级约束与工具层确定性软告警闭环

**Feature**: `017-skill-constraint-sensors`  
**Date**: 2026-12-01

## 1. 软告警与汇总报告实体（`src/shared/map-quality.ts` & `src/server/tools/warnings.ts`）

### `WarningSeverity`
- 枚举：`'P0' | 'P1' | 'P2'`
- 语义与排序权重：`P0`（权重 0，静默故障，Skill 要求立刻轻量自修最多 1 轮）< `P1`（权重 1，结构与拓扑失衡，建议按需优化）< `P2`（权重 2，窄卡/标签/父节点总览完整度，建议按需优化）。

### `AtlasWarningCode`（全部 9 项确定性告警码）

| `code` | `severity` | 作用域（`scope` 格式） | 确定性触发条件 |
|---|---|---|---|
| `indented_dsh_plot` | `P0` | `node:<nodeId>` | 正文非外层代码块内出现缩进/引用块内的 `dsh-plot` 围栏且未被顶层 `notePlots()` 提取 |
| `invalid_katex_syntax` | `P0` | `node:<nodeId>` | 节点 `title`/`summary` 行内公式或正文行内/块级公式经 `mathMarkup()` 返回 `null` |
| `view_node_overflow` | `P1` | `view:<viewId>` | `view.occurrences.length > 20`（`> 25` 时追加 Sifting 寻优轮数减半提示） |
| `shallow_subgraph` | `P1` | `view:<viewId>` | `view.id !== map.rootViewId && view.occurrences.length <= 2` |
| `group_density_extreme` | `P1` | `group:<viewId>/<groupId>` 或 `view:<viewId>` | 单组节点数 `>= 8`；或单视图含 `>= 3` 个单卡分组（节点数 `=== 1`）；或视图内未分组节点数 `>= 6` |
| `zero_edge_or_spaghetti` | `P1` | `view:<viewId>` 或 `node:<viewId>/<nodeId>` | 视图 `V >= 5 && E === 0`；或 `V >= 4 && E / V > 2.2`；或视图内单节点总度数 `>= 6` |
| `edge_label_likely_truncated` | `P2` | `relation:<relationId>` | 非空 `relation.label` 的 `visualCharWidth(label) > 7` |
| `card_text_imbalance` | `P2` | `node:<nodeId>` 或 `group:<viewId>/<groupId>` | 节点 `visualCharWidth(title) > 16`，或 `visualCharWidth(summary) > 75`，或同组（成员 `>= 2`）卡片摘要视觉宽度极差 `max - min > 50` |
| `subgraph_parent_missing_note` | `P2` | `node:<nodeId>` | 节点含 `childViewId` 且 `!node.notePath`（对应正文为空） |

### `AtlasWarning`
```ts
export interface AtlasWarning {
  code: AtlasWarningCode
  severity: WarningSeverity
  scope: string
  message: string
  fixHint: string
}
```

### `WarningReport`
```ts
export interface WarningReport {
  warnings: AtlasWarning[]
  warningsTruncated?: number
}
```
- **排序规则**：稳定排序 `P0 → P1 → P2`；同级别保持检测顺序，并按 `(code, scope)` 去重。
- **上限规则**：默认最大返回条数 `MAX_WARNINGS = 12`。若全部告警数 `<= 12`，完整返回且不含 `warningsTruncated`；若超过 12 条，保留全部 `P0` 条目，其余按序补足至 12 条（若 `P0` 超过 12 条则仅保留全部 `P0`），`warningsTruncated = totalCount - warnings.length`。
- **空告警省略**：当 `warnings.length === 0` 时，工具响应不附带 `warnings` 与 `warningsTruncated` 字段。

## 2. 增量检测作用域实体（`WarningInspectionScope`）

```ts
export type InspectionMode = 'create' | 'structural' | 'notes_only' | 'insert_note'

export interface WarningInspectionContext {
  mode: InspectionMode
  hasNotesDir: boolean
  hasRemoveNotes: boolean
  previousNotesEmpty: boolean
  notesUpdateCount: number
  touchedNodeIds: Set<string>
  touchedNoteNodeIds: Set<string>
  touchedViewIds: Set<string>
  touchedGroupKeys: Set<string>   // `${viewId}/${groupId}`
  touchedRelationIds: Set<string>
}
```

### 各模式下传感器激活矩阵

| 模式 | P0 内容/公式 | P1 视图/分组/拓扑 | P2 卡片/边标签 | P2 `subgraph_parent_missing_note` |
|---|---|---|---|---|
| `create`（无 `notesDir`） | 全量节点标题/摘要 | 全量视图/分组 | 全量节点/关系 | **豁免**（两步建图第一步） |
| `create`（含 `notesDir`） | 全量节点与正文 | 全量视图/分组 | 全量节点/关系 | 全量带子图父节点 |
| `structural`（含 `dsl`/`dslFile`） | `touchedNodeIds` 标题/摘要 + `touchedNoteNodeIds` 正文 | `touchedViewIds` + `touchedGroupKeys` | `touchedNodeIds` + `touchedGroupKeys` + `touchedRelationIds` | 仅当附带 `notesDir`/`removeNoteIds` 时检查（首批正文全量，否则 `touchedNodeIds`） |
| `notes_only`（仅 `notesDir`/`removeNoteIds`） | `touchedNoteNodeIds` 正文 | 不运行 | 不运行 | 首批批量正文（`previousNotesEmpty || notesUpdateCount >= 2`）查全量父节点；单篇修改/清空仅查 `touchedNodeIds` |
| `insert_note`（仅 `insertNote`） | `touchedNoteNodeIds` 正文 | 不运行 | 不运行 | 不运行 |

## 3. 离线体检指标实体（Tier 1 & Tier 3，`src/shared/map-quality.ts`）

### `Tier1MapMetrics`
- `mapId: string` / `title: string`
- `nodeCount: number` / `viewCount: number` / `groupCount: number` / `relationCount: number`
- `silentBadPlots: number`（`indented_dsh_plot` 总数）
- `invalidKatexCount: number`（`invalid_katex_syntax` 总数）
- `healthyViewRatio: number`（满足 `occurrences.length <= 20` 且非根视图 `>= 4` 的视图占比）
- `healthyGroupRatio: number`（满足 `2 <= memberCount <= 6` 的分组占比）
- `cardFitRatio: number`（满足 `visualCharWidth(title) <= 12`、`18 <= visualCharWidth(summary) <= 60` 且同组摘要极差 `<= 40` 的卡片占比）
- `edgeLabelFitRatio: number`（非空边标签中 `visualCharWidth(label) <= 6` 的占比，无非空标签时为 `1`）
- `nonMonochromeViewRatio: number`（节点颜色种数在 `2..4` 范围内的视图占比）
- `distinctIconCount: number`（全图不同图标种数）
- `parentNoteCoverage: number`（带 `childViewId` 父节点已有非空正文的占比，无子图时为 `1`）
- `zeroEdgeViews: number`（`V >= 5 && E === 0` 视图数）
- `overloadedNodes: number`（视图内度数 `>= 6` 节点出现次数）
- `warnings: AtlasWarning[]`

### `Tier3MapFeatures` & `Tier3BatchReport`
- 单图 7 维拓扑特征向量：
  1. `viewGroupCount`：平均每视图分组数
  2. `avgGroupNodeCount`：平均每分组节点数
  3. `dependencyRatio`：`dependency` 边占比
  4. `supplementRatio`：`supplement` 边占比
  5. `maxSubgraphDepth`：子图最大下钻深度（仅根视图为 0）
  6. `crossViewReuseRatio`：在多个视图中复用的节点占比
  7. `plotCoverageRatio`：包含合法 `dsh-plot` 图块的节点占比
- `boilerplateHeadingRate`：所有分组标题中命中泛化壳词表（如 `概述|背景|简介|核心原理|核心内容|主要内容|应用场景|总结|展望` 等完整/主干套壳词）的分组占比。
- `crossGenreDispersion`（多图批次 `maps.length >= 2` 时计算）：对 7 维向量逐维做 Z-score 标准化（标准差为 0 的维度记为 0），计算所有图对之间欧氏距离的算术平均值。
