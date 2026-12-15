# 读取与修改已有导图手册

## 1. 定位与按需读取

1. 已知 `mapId` 直接调用 `atlas_read`；未知时先调用 `atlas_list` 按标题定位，同名无法区分时请用户选择。不假设知道侧栏当前打开或选中的对象。
2. `atlas_read` 严格只读，返回实时 `dsl`、按 `nodeIds` / `viewIds` / `query` 筛选的分页 `notes`（每页 10 条）、`fingerprint` 与 `suggestedDraftDir`。
3. **视图级局部读取**：仅需查看或修改个别子图时，传入 `viewIds: ["sub-a"]`，`atlas_read` 仅返回所选视图的局部 DSL（`dslScope: "partial"`、`includedViewIds` 与 `allViewIds`）及相关笔记，无需拉取全图；省略 `viewIds` 时返回整图 DSL（`dslScope: "full"`）。
4. 按任务沿 `nextCursor` 读完所需正文，不把首页当全量，也不拉取无关笔记；后续提交原样回传 `expectedFingerprint`。

## 2. 按场景执行修改

### 仅修改节点正文
先 `atlas_read` 取得最新正文，保留未要求改动的段落与已有图片引用；将更新后的完整正文写入 `<suggestedDraftDir>/notes/<nodeId>.md`（未涉及节点无需放文件），调用 `atlas_apply({ mapId, expectedFingerprint, notesDir })`（`notesDir` 须传工作区相对完整路径如 `<suggestedDraftDir>/notes`，不可简写 `"notes"`）。

### 修改结构（视图级局部或整图）
- **视图级局部更新（推荐）**：基于 `atlas_read({ mapId, viewIds: ["sub-a"] })` 返回的局部 `dsl` 增改该视图的分组、节点、连线或新增其下级子图，调用 `atlas_apply({ mapId, expectedFingerprint, viewIds: ["sub-a"], dsl, notesDir? })`。未在 `viewIds` 中的其他视图、节点与关系原样保留，绝不误删。
  - **引用视图优先**：当用户引用携带 `视图 <viewId>` 且要求在节点“旁边/本视图”新增、连线或调整结构时，默认以该 `<viewId>` 为目标，先用 `atlas_read({ mapId, viewIds: ["<viewId>"] })` 核实节点出现位置，再以相同 `viewIds` 局部提交；引用来源失效或视图归属不明确时先向用户确认，不按节点首次声明位置猜测。
  - **保留未改行与展开定义**：局部 DSL 会将所选视图内首次出现的复用节点展开为完整定义，保留读取结果中的未改行与原定义（不强行改写为 `- @<nodeId>`，也不顺带改动共享节点内容）；公式保留单反斜杠（Markdown 中写 `\frac`，JSON 参数字符串中对应 `\\frac`），避免二次转义。
- **整图结构更新**：省略 `viewIds` 并基于整图 `dsl` 局部增改，沿用原图分组轴、`rootViewId`、未改节点 ID 与 `childViewId`（已有子图优先扩展，共享概念用 `- @<nodeId>` 复用；需查阅 DSL 语法时调用 `atlas_guide({ topics: ["create"] })`）。
- 未改节点正文与手动坐标自动保留，旧格式同事务静默升级。报错时一次性按全部 `dsl:<行号>` 诊断修完返回的 `draftFile`，再用 `dslFile`（与原 `notesDir`）重试。

### 侧栏引用定点操作
- **正文位置引用定点插入**：用户带「正文位置」引用要求插入单个公式或图表时，先 `atlas_read` 核对，将原 `anchor` 传给 `atlas_apply` 的 `insertNote: { nodeId, anchor, kind, markdown }`（与 `dsl` / `dslFile` / `viewIds` / `notesDir` / `removeNoteIds` 互斥；`kind` 为 `inline_formula`、`display_formula` 或 `plot`，行内优先 `\(...\)`，图表用新唯一 `id`）。定位失败时保留原正文请用户重新选点，不用 `notesDir` 覆盖绕过。
- **图表引用修改**：先 `atlas_read` 核对图块 `id` 与引用快照；图块已变化或找不到时说明情况并请用户重新引用。
- 仅收到引用或用户只提问时不写入。

## 3. 删除保护与清空正文（两步确认）

- 清空节点正文通过 `removeNoteIds: ["node-a"]` 显式声明，不写入空 `.md` 文件。
- 当变更会删除节点、视图、分组、出现位置、关系、图块或清空正文时，`atlas_apply` 返回 `preview_required`，并**直接附带 `removals` 清单、可提交确认的 `previewToken`**（以及 `expectedFingerprint`、`affectedIds` 与草稿路径）。
- 区分“仅从当前视图移除出现位置”与“全图删除节点/子图/正文”：
  - 若用户已明确指定删除目标，且 `removals` 与要求范围**完全一致**，直接携带该 `previewToken` 与同一 `expectedFingerprint`、`dslFile`（或原 `dsl`）/ `viewIds` / `notesDir` / `removeNoteIds` 再次调用 `atlas_apply` 即可落盘（无需再额外调用 `atlas_preview`；仅想纯只读预演时可单独调用 `atlas_preview`）。
  - 若 `removals` 涉及额外节点、共享节点、其他视图、子图、正文或意外级联删除，必须先向用户展示影响清单并等待明确确认，不可擅自提交。

## 4. 告警、幂等与异常处理

- **软告警**：收到 `P0`（`indented_dsh_plot`、`invalid_katex_syntax`）按返回的精确文件路径与行号（如 `notes/<id>.md:<行号>`）及 `fixHint` 局部自修 1 轮；`P1`/`P2` 按需优化，不因轻微提示循环改图。
- **幂等**：`operationId` 为可选参数，日常单次修改可省略；仅在重试完全相同的写请求时复用同一 `operationId`，参数或版本变化时不要复用旧值。`version_conflict` / `cursor_expired` 时仅按需重读目标 `viewIds` / `nodeIds` 核对差异后再提交，不盲目覆盖或反复搜索插件目录。
- **异常与清理**：`permission_denied`、`failed_rolled_back`、`recovery_required` 以及宿主策略拒绝/取消均如实报告，不绕过、不自动恢复。`atlas_list.incompleteCreates` **仅在用户明确要求清理指定记录时**调 `atlas_cleanup_create`，禁止为了重试创建自行清理；`create_discarded` 后停用旧 ID。
- **能力范围**：精确坐标、背景尺寸与对齐等未开放能力如实说明，不冒充完成；可引导用户在侧栏点击「编辑」原位修改 Markdown/公式、拖拽图片图表或右键引用。
