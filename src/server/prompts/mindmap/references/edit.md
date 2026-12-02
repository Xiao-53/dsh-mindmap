# 读取与修改已有导图手册

## 1. 定位与按需读取

1. 已知 `mapId` 直接调用 `atlas_read`；未知时先调用 `atlas_list` 按标题定位，同名无法区分时请用户选择。不假设知道侧栏当前打开或选中的对象。
2. `atlas_read` 严格只读，返回实时 `dsl`、按 `nodeIds` / `viewIds` / `query` 筛选的分页 `notes`（每页 10 条）、`fingerprint` 与 `suggestedDraftDir`。
3. 按任务沿 `nextCursor` 读完所需正文，不把首页当全量，也不拉取无关笔记；后续提交原样回传 `expectedFingerprint`。

## 2. 按场景执行修改

### 仅修改节点正文
先 `atlas_read` 取得最新正文，保留未要求改动的段落与已有图片引用；将更新后的完整正文写入 `<suggestedDraftDir>/notes/<nodeId>.md`（未涉及节点无需放文件），调用 `atlas_apply({ mapId, expectedFingerprint, operationId, notesDir })`。

### 修改结构（增改节点、标题摘要、分组、子图、连线）
基于 `atlas_read` 返回的 `dsl` 局部增改，沿用原图分组轴、`rootViewId`、未改节点 ID 与 `childViewId`（已有子图优先扩展，共享概念用 `- @<nodeId>` 复用；DSL 写法可调用 `atlas_guide({ topics: ["create"] })` 或阅读 [create.md](./create.md)）。调用 `atlas_apply({ mapId, expectedFingerprint, operationId, dsl, notesDir? })`，未改节点正文与手动坐标自动保留，旧格式同事务静默升级。报错时只修返回的 `draftFile` 再用 `dslFile` 重试。

### 侧栏引用定点操作
- **正文位置引用定点插入**：用户带「正文位置」引用要求插入单个公式或图表时，先 `atlas_read` 核对，将原 `anchor` 传给 `atlas_apply` 的 `insertNote: { nodeId, anchor, kind, markdown }`（与 `dsl` / `dslFile` / `notesDir` / `removeNoteIds` 互斥；`kind` 为 `inline_formula`、`display_formula` 或 `plot`，行内优先 `\(...\)`，图表用新唯一 `id`）。定位失败时保留原正文请用户重新选点，不用 `notesDir` 覆盖绕过。
- **图表引用修改**：先 `atlas_read` 核对图块 `id` 与引用快照；图块已变化或找不到时说明情况并请用户重新引用。
- 仅收到引用或用户只提问时不写入。

## 3. 删除保护与清空正文

- 清空节点正文通过 `removeNoteIds: ["node-a"]` 显式声明，不写入空 `.md` 文件。
- 当变更会删除节点、视图、分组、出现位置、关系、图块或清空正文时，`atlas_apply` 返回 `preview_required`（附 `draftFile` / `notesDir`）。
- 随后使用**同一 `expectedFingerprint`** 与完全一致的 `dslFile` / `notesDir` / `removeNoteIds` 调用只读 `atlas_preview`，核对 `removals` 并取得 `previewToken`，再携带 `previewToken` 调用 `atlas_apply`（预览不代表已保存）。

## 4. 告警、幂等与异常处理

- **软告警**：收到 `P0`（`indented_dsh_plot`、`invalid_katex_syntax`）按 `fixHint` 局部自修 1 轮；`P1`/`P2` 按需优化，不因轻微提示循环改图。
- **幂等**：`operationId` 在完全相同请求重试时保持不变，参数或版本变化时换新 ID；`version_conflict` / `cursor_expired` 时重读再评估，不盲目覆盖。
- **异常与清理**：`permission_denied`、`approval_required`、`failed_rolled_back`、`recovery_required` 如实报告，不绕过、不自动恢复。`atlas_list.incompleteCreates` 仅在用户明确要求清理时调 `atlas_cleanup_create`；`create_discarded` 后停用旧 ID。
- **能力范围**：精确坐标、背景尺寸与对齐等未开放能力如实说明，不冒充完成；可引导用户在侧栏点击「编辑」原位修改 Markdown/公式、拖拽图片图表或右键引用。
