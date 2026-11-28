# Grammar & Diff Contract: 轻量 Markdown DSL（`map.atlas.md`）

**Feature**: `015-unified-dsl-draft-workflow` | **Date**: 2026-11-29

---

## 1. 语法结构（BNF 概要）

```text
Document      := Header* ViewSection+
Header        := "# " MapTitle
               | "<!--" ... "-->"            (单行注释，忽略)

ViewSection   := ViewHeader (GroupSection | NodeItem | RefItem)* EdgeSection?
ViewHeader    := "## view " ViewId " | " ViewTitle ViewMeta?
ViewMeta      := " (of " NodeId ")"
               | " (" MetaKV (", " MetaKV)* ")"
MetaKV        := "parent: " (ViewId | "null")
               | "center: " NodeId

GroupSection  := GroupHeader (NodeItem | RefItem)*
               | "### ungrouped" (NodeItem | RefItem)*
GroupHeader   := "### group " GroupId " | " GroupNumber " | " GroupTitle GroupCat?
               | "### group " GroupId " | " GroupTitle GroupCat?
GroupCat      := " [" Category "]"

NodeItem      := "- " NodeId NodeMeta? " " EscapedTitle SubviewLink? (" | " SummaryLine)?
                 (NEWLINE IndentedQuote)*
NodeMeta      := " [" (Icon | Category) (","? " " (Icon | Category))* "]"
SubviewLink   := " -> sub:" ViewId
IndentedQuote := "  > " SummaryContLine

RefItem       := "- @" NodeId

EdgeSection   := "### edges" EdgeItem*
EdgeItem      := "- " ("[" RelId "] ")? NodeId (" -> " | " ..> ") NodeId (" : " Label)?
```

---

## 2. 缺省推导与双向指针规则

1. **根视图**：首个 `## view` 自动作为 `rootViewId`，若未显式声明 `parent`，默认 `parentViewId = null`。
2. **多层子图双向对齐**：
   - 在视图 `V` 的节点行声明 `-> sub:childViewId` 时，自动设置 `node.childViewId = childViewId`、`childView.centerNodeId = node.id`、`childView.parentViewId = V`；
   - 在子图头声明 `(of nodeId)` 或 `(center: nodeId)` 时，自动回填 `node.childViewId = childView.id`，并以该节点首次出现视图作为默认 `parentViewId`（显式 `(parent: ...)` 优先生效）；
   - 两端同时声明但目标不一致时直接报 `invalid_data` + 行号诊断。
3. **颜色与图标默认值**：
   - 省略 `category`：继承当前所属 `group.category`，未分组默认 `blue`；
   - 省略 `icon`：带 `-> sub:` 默认 `layers`，否则默认 `book`。
4. **分组编号默认值**：
   - 两段式 `### group g1 | 1. 标题` 自动提取 `number = "1"`、`title = "标题"`；
   - 未带数字前缀时自动按视图内 1 起顺序编号。
5. **连线类型与关系 ID**：
   - `->` 编译为 `dependency`，`..>` 编译为 `supplement`；
   - 省略 `[relId]` 时自动生成确定性唯一 ID `${fromId}-${type === 'supplement' ? 'sup' : 'to'}-${toId}`（同签名跨视图复用同 ID，冲突追加 `-2`、`-3`）。

---

## 3. 无损往返转义规则（Round-Trip Guarantees）

- **标题中的 `|`** ：导出 `formatAtlasDsl` 将节点标题中的 `|` 转义为 `\|`；解析 `parseAtlasDsl` 按首个未转义 `|` 切分节点头与摘要，并还原节点头中的 `\|` 为 `|`。
- **多行摘要**：若 `node.summary` 含 `\n`，导出时首行跟在 `| ` 后，后续各行输出为 `  > <line>`（空行输出 `  >`）；解析时将后续 `>` 行以 `\n` 拼回原摘要。
- **空分组**：`formatAtlasDsl` 始终输出所有 `view.groups`（即使该组 `occurrences` 为空），`parseAtlasDsl` 完整保留空分组。
- **跨视图共享节点**：首次出现输出完整节点行，后续视图输出 `- @<nodeId>`；非根视图显式输出 `(parent: ..., center: ...)` 确保共享节点的父视图归属 100% 不漂移。

---

## 4. 差异更新语义（`diffMapToChanges`）

1. **根视图身份稳定**：不允许通过修改 DSL 更换 `rootViewId`，违背直接报 `invalid_data`。
2. **关系身份智能复用**：若目标 DSL 中某连线的 ID 不在现图 `relations` 中，但现图存在尚未匹配且 `(fromNodeId, toNodeId, type, label ?? '')` 完全一致的关系，自动复用该原关系 ID（并同步替换目标视图 `relationIds`），避免无故触发删除拦截。
3. **严格变更执行序**：
   `set_map_title` → 解除变更/已删节点的旧 `set_child_view(null)` → `add_node` / `update_node` → `add_view` → `update_view` + 分组/出现位置增改删 → 绑定新 `set_child_view` → `add_relation` / `update_relation` / `set_view_relations` / `remove_relation` → `delete_view` → `delete_node` → `set_note`（仅 `notesDir` 中提及节点）→ `remove_note`（仅 `removeNoteIds` 中显式节点）。
4. **未提及节点与 `removeNoteIds` 边界**：`notesDir` 仅更新包含 `.md` 文件的节点正文；未出现在 `notesDir` 且不在 `removeNoteIds` 中的节点完整保留原有正文与磁盘路径。`removeNoteIds` 中若包含目标结构中不存在的节点（含本次 `dsl` 已删除的节点）直接报 `invalid_data`；若指向目标结构中存在但当前本无笔记的节点则视作无变化跳过。
