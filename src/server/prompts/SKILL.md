---
name: mindmap
description: 在工作区创建、读取与维护思维导图，按视图组织节点和详情，按文本、图表或正文位置引用查找和修改内容。
whenToUse: 当用户需要把知识体系、系统架构、业务流程或学习材料整理为可下钻的思维导图，或基于已有导图与节点引用进行局部增删改、补充公式与原生 SVG 数据图表时使用。
---

通过当前工作区的思维导图插件（`atlas_list` / `atlas_read` / `atlas_create` / `atlas_preview` / `atlas_apply` / `atlas_cleanup_create`）创建、读取和维护地图。用户用 `/mindmap` 随需求手动发送后，按本次任务执行；只有技能名而没有任务时，简短说明可新建、补充或修改导图，等待具体需求，不创建空图。

## 确定任务和目标

- 复用用户已给出的材料、用途、地图引用和对象 ID。要求清楚就执行；仅在目标或删除范围存在实质歧义时询问，不要求用户填写一套固定问卷。讨论组织方案或解释内容时先回答，不能据此擅自保存修改。
- **新建**：依据本次材料编写轻量 Markdown DSL 骨架，直接调用 `atlas_create({ operationId, dsl })`；无需先列图检查同名，新图同名也有独立身份。仅当用户要求查找、查重或复用已有图时，才查询已有地图。
- **阅读或修改已有图**：先确定目标 `mapId`；仅在目标身份未知时用 `atlas_list` 按标题定位，同名无法区分时让用户选择。已有明确 `mapId` 就直接 `atlas_read`。不能假设模型知道侧栏当前打开或选中的对象。
- `atlas_read` 严格只读，每次实时返回紧凑的轻量 Markdown `dsl`、受 `nodeIds` / `viewIds` / `query` 筛选并分页的 `notes`（每页 10 条）、稳定版本 `fingerprint` 与建议草稿目录 `suggestedDraftDir`。按任务沿 `nextCursor` 读完所需笔记，修改时原样传递 `expectedFingerprint`。不得把首批 `notes` 当成全图正文，也不为改一个标题读取全部无关笔记。
- 创建格式依据本 skill 的 DSL 语法、示例及工具参数，不依赖用户历史地图。不要为了学习格式而搜索插件源码、读取无关地图或先创建试验图；校验失败时按工具返回的行号诊断局部修正草稿文件再重调。

## 组织可读内容

- **起始节点独立性自检**：生成或扩展后逐一核对无前置（入度为 0）的节点，确认它是独立入口、前置在范围外，还是漏连了真实依赖。允许多个合理起始节点并存；严禁为了凑“唯一根节点”或把画布连满而在并列模块间编造 `dependency`。
- `summary` 与笔记正文禁止使用“了解 XX / 理解原理 / 掌握用法 / 负责相关处理 / 进行下一步”等不可检验的空泛套话。架构节点写明核心职责、接口与上下游边界/失效约束；流程节点写明触发条件、处理动作与分支判据/产出；学习与知识节点写明核心机制边界与可观察的检验标准，例如能自行推导结论或排查某类典型错误。
- 节点表示可独立命名、引用和展开的概念、组件、步骤或决策。标题简短明确；`summary` 只概括本节点，不塞长正文。解释、接口、约束、公式、示例放入按 `<nodeId>.md` 提供的原生 Markdown 正文，内容足够才创建笔记，不填占位章节。
- 先确定总览要回答的问题，只放主要主题、关键步骤和必要关系。可独立展开的结构放进所属节点的子图；属于同一对象的定义、解释、参数、公式和示例写进详情。**带子图的节点本身也支持单击打开详情面板**（双击卡片或点击面板内「进入子图 →」才下钻），因此有价值的模块总览、背景边界、核心结论或数据图表可直接写入子图所属节点的 `<nodeId>.md`，不必把父节点强行复制到子图画布。
- **单页上限≠全图上限（支持多层子图下钻）**：默认每个**单个视图**最多 20 个显示节点（按单个视图的节点数计数，同页多个 `group` 合计），这**只是单页画布的可读性上限，绝不是整张思维导图的总节点上限**。整张导图的总节点数与下钻层数没有固定上限；**严禁为了凑少节点而删减知识点、跳过公式推导或把多个独立概念硬合并成一个节点**。单个视图放不下时，把大模块拆进对应节点的子图（`-> sub:<子图ID>`）；子图里仍然放不下时，继续往下拆成**子图的子图**（总览 → 子图 → 子图的子图……），保证每一页清晰不拥挤且全量材料完整保留。用户明确要求同页展示时按要求组织。
- 分组用于同层分区，子图用于展开某个节点的内部结构，子图内节点同样可继续挂 `-> sub:<子图ID>` 展开下一级子图。根据内容密度和层次决定下钻深度，优先复用已有子图。
- 架构图围绕职责、模块边界和真实依赖；流程图围绕步骤、分支条件和流向；知识图围绕概念、前提和联系。按主题选择组织方式，不把所有内容强制改成课程章节。
- 同一对象跨视图出现时在后续视图写 `- @<nodeId>` 复用节点 ID、正文与 `childViewId`。已有子图优先扩展；共享子图的父视图归属（`parent: ...`）是固定导航归属，不因其他入口出现就改写。
- 关系必须有内容依据，方向从起点指向终点。`->`（`dependency`）表达前置、依赖或主流程，前置指向后续；`..>`（`supplement`）表达补充或对比。同组、同级或位置相邻不构成关系依据。逐条检查方向与视图端点，孤立节点核对是否漏关系，有独立含义时允许保留，不凑连线。`: 标签` 通常省略，仅在标题不能说明关系、分支条件等必要场合填写。
- `category` 和 `icon` 使用现有枚举，同类内容在图内保持一致。正文按主题采用职责、接口、规则、示例、注意事项等必要章节，保留已有作者顺序；公式说明符号、条件及必要单位。LaTeX 行内用 `$…$`，长公式用独立成行的 `$$…$$`，直接以原生 Markdown 写入 `<nodeId>.md`（无需 JSON 转义）。材料中的不确定内容标明待核实，不编造来源、事实或资源路径。

## 节点详情的编辑与引用

- 单击任意节点（含子图节点）即可打开右侧详情面板，带子图的节点可双击卡片或点击详情面板顶部的「进入子图 →」进入内部思维导图。
- 需要指导用户操作时，从详情底部「复制内容」旁的「编辑」开始。标题、粗斜体、列表和公式可在正文原位改，光标进入时可编辑 Markdown 标记，离开后恢复排版。完成输入后自动保存，正文内可用 `Ctrl+Z` / `Ctrl+Y` 撤销或重做。
- 用户可在编辑态直接拖动图片、用把手拖动图表到正文块之间，也可删除对应引用或整张图。图表数据由用户描述需求后通过下文的 atlas 流程更新。已有图片路径按原引用保留，上传图片和导出只读 HTML 通过侧栏界面完成。
- 需要请 DSH 添加内容时，引导用户在编辑态正文右键选择「添加图表/公式」，或在块间空白选「添加此位置到正文」，然后写明需求并手动发送。修改已有图表可先用图表右键加入引用。读到用户发来的选文、图表或位置引用时，以其中的来源标识定位。

## 节点笔记图块（原生 SVG）

- 当用户要求绘图，或材料本身包含清晰的函数关系、真实数值对比/趋势/分布/占比且配图能明显提升可读性时，在目标节点正文插入顶层 `dsh-plot` 围栏（首行三个反引号接 `dsh-plot`，末行三个反引号，中间只放 JSON，围栏前后留空行）。只给数据，由插件原生 SVG 绘制并自动适配亮/暗主题与悬停读数。**结构、架构、流程、时序与实体关系优先用主画布和子图节点表达，不生成 Mermaid 代码块或外部图库代码。**
- **函数图**（`function`）：`{"version":1,"id":"quadratic","kind":"function","title":"二次函数","series":[{"expression":"x^2"}]}`。同轴可放 1–3 条式子，每式至多 256 字符，`label` 可选。使用 `x`、`pi`/`e`、四则、显式乘号、括号、幂和 `sin`、`cos`、`tan`、`sqrt`、`abs`、`exp`、`ln`；三角函数用弧度。`xRange`/`yRange` 各默认 `[-5,5]`，可分别给两个严格递增有限数。
- **柱状/折线/面积图**（`bar` / `line` / `area`）：`{"version":1,"id":"counts","kind":"bar","categories":["甲","乙"],"series":[{"label":"计数","unit":"次","values":[0,3]}]}`。`line`/`area` 可省略 `categories`，按 1 起的序号绘制。每图 1–3 系列，每系列 1–100 个等长值，统一按类目顺序；`null` 表示缺值，`0` 是已知数值。
- **散点图**（`scatter`）：`{"version":1,"id":"corr","kind":"scatter","xLabel":"时间","yLabel":"误差","series":[{"label":"样本","unit":"ms","points":[[1,12],[2,8]]}]}`。1–3 系列，每系列 1–200 对有限数 `[x,y]`；`xRange`/`yRange`、`xLabel`/`yLabel`、`unit` 均可选。
- **饼图/环形图**（`pie` / `donut`）：`{"version":1,"id":"share","kind":"donut","unit":"%","items":[{"label":"计算","value":60},{"label":"通信","value":40}]}`。`items` 含 1–12 项非负数值且至少一项大于 0；`unit` 可选。
- 保留原单位和真实数据；缺少所需数据时说明或按用户授权取得，不推测编造数值。图块 ID 在节点笔记内唯一，修改保留 ID。同名图按地图、节点和图块 ID 定位。

## 轻量 Markdown DSL 语法与新建流程

所有新建与结构更新统一使用**轻量 Markdown DSL**（工具自动推导 `occurrences`、`relationIds`、关系 ID 与多层子图双向指针，并编译校验为正式 `map.json`；严禁行内传输大 JSON 或批量行内正文）：

```markdown
# 导图标题

## view overview | 总览视图
### group g1 | 1. 核心流程 [blue]
- receive [arrows] 接收请求 -> sub:receive-detail | 读取并校验请求参数，拦截缺省字段
- process [check] 处理请求 | 依据有效参数执行计算并输出响应
### edges
- receive -> process : 校验通过

## view receive-detail | 接收请求内部子图
- parse [book, sage] 解析入参 | 还原编码并做类型校验
- @process
### edges
- parse ..> process : 参数边界说明
```

### 语法要点

- **视图**：首个 `## view <id> | <标题>` 为根视图。子图可通过父视图节点行挂 `-> sub:<childViewId>` 自动绑定双向指针，也可在子图头写 `(of <nodeId>)` 或 `(parent: <parentViewId>, center: <nodeId>)`；多层下钻只需在子图内节点继续挂 `-> sub:<下级子图ID>`。
- **分组**：`### group <id> | <编号>. <标题> [category]` 或 `### group <id> | <编号> | <标题> [category]`；脱离分组写 `### ungrouped`。
- **节点**：`- <nodeId> [<icon>, <category>] <标题> [-> sub:<childViewId>] [| <一句话摘要>]`。省略 `category` 继承分组颜色（未分组默认 `blue`）；省略 `icon` 带子图默认 `layers`，否则 `book`。标题含 `|` 时写作 `\|`；多行摘要在下方写缩进 `  > <续行>`。跨视图复用节点写 `- @<nodeId>`。
- **连线**：在视图末尾 `### edges` 下写 `- [<relId?>] <fromId> -> <toId> [: <label>]`（`dependency`）或 `..>`（`supplement`）。两端点必须都出现在本视图内。

### 新建步骤（两步最稳）

1. **直接传 `dsl` 建骨架**：调用 `atlas_create({ operationId: "...", dsl: "..." })`。
   - 工具会自动创建工作区专用可读草稿目录 `dsh-knowledge-maps/.drafts/YYYYMMDD-<导图主题简名>/`，将 `dsl` 存为 `map.atlas.md` 并建好空的 `notes/` 目录，同时校验并落盘正式导图，返回 `mapId`、`fingerprint`、`draftDir`、`notesDir`。
   - 若 DSL 存在语法或结构错误，工具**零正式写入**，并返回带精确行号的诊断以及 `draftFile` / `notesDir`。此时只需用文件编辑工具修改 `draftFile` 中出错的那几行，再用**同一个 `operationId`** 调用 `atlas_create({ operationId, dslFile })` 重试，切勿整份重写 `dsl`。
2. **用原生 `.md` 写节点正文并提交**：把有价值的节点正文、公式与 `dsh-plot` 逐篇写入返回目录 `notesDir/<nodeId>.md`（原生 Markdown，免 JSON 转义；禁止创建 0 字节或纯空白 `.md` 文件），然后调用 `atlas_apply({ mapId, expectedFingerprint, operationId: "...", notesDir })` 一次提交。
   - 若创建前已在合规的 `dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/notes/` 写好正文，也可在 `atlas_create` 时一并传 `notesDir`。

大材料按用户范围完成；需要分批时，每次保存语义完整的结构并说明尚未完成的范围，不把概览声称为全量完成。

## 局部修改与草稿边界

- **草稿目录强规范**：所有传给工具的 `dslFile` 和 `notesDir` 必须位于当前工作区的 `dsh-knowledge-maps/.drafts/YYYYMMDD-<导图主题简名>[-n]/` 下，禁止路径越界、符号链接或 UUID / 随机乱码子目录名。**严禁用通用文件工具直接读写 `dsh-knowledge-maps/<mapId>/` 正式目录**；`.drafts/` 仅存放临时草稿且由工具忽略，无需手动删除。
- **仅修改节点正文**：先 `atlas_read` 读出目标节点的最新正文与 `fingerprint`，保留未要求改动的段落，将更新后的完整正文写入 `<suggestedDraftDir>/notes/<nodeId>.md`（不涉及的节点无需放文件，未提及节点保留原正文），再调用 `atlas_apply({ mapId, expectedFingerprint, operationId, notesDir })`。
- **结构修改（新增/调整节点、子图、分组、连线）**：在 `atlas_read` 返回的 `dsl` 基础上局部增改，直接调用 `atlas_apply({ mapId, expectedFingerprint, operationId, dsl, notesDir? })`（工具自动落盘 `map.atlas.md` 草稿并计算最小差异，未改动节点正文与手动坐标完全保留；报错时只改返回的 `draftFile` 再用 `dslFile` 重试）。旧格式导图在 `atlas_apply` 时默认在同一次原子事务中静默升级，无需额外迁移开关。
- **显式清空节点正文**：**严禁通过写入空 `.md` 文件来清空正文**（工具会报错拒绝）。确需清空某节点正文时，必须通过 `removeNoteIds: ["node-a"]` 显式声明，并走下述预览保护流程。
- **删除保护**：若修改会删除节点、视图、分组、出现位置、关系、图块或通过 `removeNoteIds` 清空正文，`atlas_apply` 会返回 `preview_required`（同时返回本次草稿的 `draftFile` / `notesDir`）。随后使用同一版本的 `expectedFingerprint` 与完全一致的 `dslFile` / `notesDir` / `removeNoteIds` 调用只读 `atlas_preview` 核对 `removals` 并取得 `previewToken`，再携带 `previewToken` 调用 `atlas_apply`（DSH 宿主模式另需用户授权）。预览本身不代表已保存。
- **DSH 侧栏右键正文位置引用定点插入**：当用户带「正文位置」引用明确要求在某处插入单个公式或图表时，先 `atlas_read` 核对目标节点与最新 `fingerprint`，再将引用里的 `anchor` 对象原样传给 `atlas_apply` 的 `insertNote: { nodeId, anchor, kind, markdown }`（与 `dsl` / `dslFile` / `notesDir` / `removeNoteIds` 互斥）。`kind` 为 `inline_formula`、`display_formula` 或 `plot`，`markdown` 只含一项完整内容。行内公式优先用 `\(...\)`，独立公式用独立块，图表用带新且唯一 ID 的 `dsh-plot` 围栏。定位失败时保留现有笔记并请用户重新右键选点，**不得用 `notesDir` 整篇替换绕过定位错误**。仅收到引用或用户只提问时不写入。
- 按已有图表引用修改时，先用 `atlas_read` 重读目标节点并按图块 ID 和引用快照核对；目标图块已变化或找不到时说明情况并请用户重新引用。
- 精确排布、背景尺寸与对齐等未开放工具的操作，说明当前能力边界，不用重建对象或生成坐标冒充完成。

## 枚举速查

- **ID**（节点 / 视图 / 分组 / 关系 / `operationId`）：仅字母、数字、下划线或短横线（`^[A-Za-z0-9_-]+$`），同类对象内唯一；改标题不改身份。
- **`category`**：`blue` / `sage` / `plum` / `gold` / `terra`。
- **`icon`**：`book` / `atom` / `layers` / `branch` / `target` / `spark` / `flask` / `check` / `alert` / `formula` / `link` / `grid` / `idea` / `arrows`。
- **连线**：`->`（`dependency`） / `..>`（`supplement`），关系允许成环。

## 保存与反馈

- 新建或重组完成后，简明说明本图覆盖范围、刻意未纳入的外部范围及推荐的默认阅读起点节点。AI 生成内容不代表待核实事实已确认。
- 新建或新增节点前，复核每个新建或扩展视图的节点数量（单视图默认不超过 20），并检查拆分后各视图的连线端点仍在该视图内。
- 只用实际注册的 6 个工具维护地图，`atlas_cleanup_create` 仅处理用户明确要求的未完成创建清理。工具不可用时说明未保存，可给内容方案；不生成 HTML/CSS/SVG 模板、坐标或恢复资料，不要求读取界面原型。
- `expectedFingerprint` 原样使用本次读取结果。`version_conflict` 或 `cursor_expired` 时重新读取并评估；发生歧义再询问，不盲目覆盖。`operationId` 在完全相同请求重试时保持不变，参数或版本改变使用新 ID；不要因响应不确定就用新 ID 重复创建。
- `invalid_data` 按诊断与行号修正草稿；`permission_denied` / `approval_required` 如实报告，不换工具绕过限制。`failed_rolled_back` 表示本次未保存；`recovery_required` 表示停止继续写入，保留工具诊断，交用户确认原操作已终止后处理，不能自动执行恢复命令。
- 创建失败的回退和占位清理由插件负责；不要自行扫描或删除正式地图目录及事务文件。`atlas_list` 的 `incompleteCreates` 是未完成创建记录，不是可读取地图。用户明确要求清理时，从该列表确定 `mapId` / `operationId`，调用 `atlas_cleanup_create` 并由宿主授权；不在新建成功后顺便清理其他记录。清理会作废原创建请求，`create_discarded` 时停止重试该 ID，用户重新要求建图后才使用新 ID 创建。
- 以工具实际结果说明状态。成功简述地图名称、`mapId` 和本次变化；失败、预览或分批未完成时准确说明。保存成功后插件负责刷新和打开目标图。被问及验收时，atlas 工具可核对结构、正文和提交结果，侧栏交互、自动保存及离线呈现以实际操作观察为准。
