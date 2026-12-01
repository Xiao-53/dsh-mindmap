# dsh-mindmap 现行 Skill、Prompt 与对外工具契约原文基线

> **文档职责**：本文件 **100% 保留当前仓库（v0.4.7 / commit `21bba7d`）向模型暴露的全部真实文本与 Schema 原文**，不做二次改写或主观删节，确保 Google Deep Research 看到的是未经失真的真实基线。
> **源码来源**：
> - `src/server/prompts/SKILL.md`
> - `src/server/prompts/authoring.ts` & `src/server/prompts/register.ts`
> - `src/server/tools/engine.ts` & `src/server/tools/schemas.ts` & `src/server/tools/index.ts`
> - `src/mcp/schema.ts` & `src/mcp/server.ts`
> - `src/client/reference-source.ts`

---

## 1. 运行时注入通路说明

插件存在两条向模型提供 Skill / 指令与工具的通路，两者共享同一份 `SKILL.md` 正文与同一套 6 个工具：

1. **DSH 原生插件通路**（主通路）：
   - `src/server/prompts/authoring.ts` 读取 `src/server/prompts/SKILL.md`（构建期由 esbuild 内联进 `lib/index.js`），解析 YAML frontmatter（`name`、`description`、`whenToUse`）与正文 `mindmapAuthoring`。
   - `src/server/prompts/register.ts` 调用 `ctx.skills.register({ name, description, whenToUse, source: 'bundled', content: mindmapAuthoring })` 注册为 `/mindmap` 虚拟 skill。
   - `src/server/tools/index.ts` 通过 `ctx.tools.register(defineTool(...))` 注册 `ATLAS_TOOLS` 中的 6 个工具，参数 schema 由 `src/server/tools/schemas.ts` 中的 Zod Schema 经 `z.toJSONSchema` 转换而来。
2. **独立 stdio MCP Server 通路**（`src/mcp/server.ts`）：
   - 在 `initialize` 响应的 `instructions` 字段以及 `prompts/get`（`name: "mindmap"`）中下发 `externalMindmapInstructions`（仅将 `SKILL.md` 首段替换为适配 MCP 的 `externalOpening`，其余段落与 `SKILL.md` 完全一致）。
   - 在 `tools/list` 中暴露同一套 6 个工具（`name`、`description`、`annotations` 来自 `ATLAS_TOOLS`，`inputSchema` 来自 `src/mcp/schema.ts` 的 `UNIFIED_TOOL_SCHEMAS`）。

> **关于 `docs/mindmap-authoring-prompts.md` 的边界说明**：仓库中另有一份历史开发参考文档 `docs/mindmap-authoring-prompts.md`，该文件**不会被插件加载或注入给模型**，其中包含早期直接传输 JSON（`0.3.0`）的历史说明；当前运行时唯一生效的提示词源文件为 `src/server/prompts/SKILL.md`。

---

## 2. 现行 `src/server/prompts/SKILL.md` 完整原文

以下是 `src/server/prompts/SKILL.md`（第 1–131 行）逐字原文：

````markdown
---
name: mindmap
description: 在工作区创建、读取与维护思维导图，按视图组织节点、行内 Markdown/LaTeX 标题摘要与详情笔记，按文本、图表或正文位置引用查找和修改内容。
whenToUse: 当用户需要把知识体系、系统架构、业务流程或学习材料整理为可下钻的思维导图，或基于已有导图与节点引用进行局部增删改、补充公式与原生 SVG 数据图表时使用。
---

通过当前工作区的思维导图插件（`atlas_list` / `atlas_read` / `atlas_create` / `atlas_preview` / `atlas_apply` / `atlas_cleanup_create`）创建、读取和维护地图。用户用 `/mindmap` 随需求手动发送后，按本次任务执行；只有技能名而没有任务时，简短说明可新建、补充或修改导图，等待具体需求，不创建空图。

## 1. 任务路由与读取原则

- **先判意图再行动**：要求明确就直接执行；仅在目标地图或删除范围存在实质歧义时询问，不让用户填固定问卷。讨论组织方案或解释内容时先回答，不擅自保存修改。
- **新建导图**：直接依据材料编写轻量 Markdown DSL，调用 `atlas_create({ operationId, dsl })`；**无需先调 `atlas_list` 查重**（同名新图也有独立身份）。仅在用户明确要求查找、查重或复用已有图时才列图。
- **读取/修改已有导图**：已有 `mapId` 直接 `atlas_read`；身份未知时先 `atlas_list` 按标题定位，同名无法区分时请用户选择。不能假设模型知道侧栏当前打开或选中的对象。
- **按需读取**：`atlas_read` 严格只读，每次返回实时转译的 `dsl`、按 `nodeIds` / `viewIds` / `query` 筛选的分页 `notes`（每页 10 条）、稳定版本 `fingerprint` 与 `suggestedDraftDir`。按任务沿 `nextCursor` 翻页读完所需正文，不把首批 `notes` 当全图正文，也不为小改动拉取无关笔记；后续修改原样回传 `expectedFingerprint`。
- **格式以本 skill 为准**：严禁为学习格式而搜索插件源码、读取无关历史地图或试建试验图；报错时按工具返回的行号诊断局部修正草稿文件再重试。

## 2. 内容设计与排版规范

### 2.1 节点标题（`title`）与卡片介绍（`summary`）：主动使用行内 Markdown 与 LaTeX

- 节点表示可独立命名、引用和展开的概念、组件、步骤或决策。`title` 简短明确；`summary` 用 1–2 句凝练概括本节点，不塞长正文。
- **双字段原生支持行内富文本**：`title` 与 `summary` 均支持**行内 Markdown**（`**粗体**`、`*斜体*`、`` `行内代码` ``、`~~删除线~~`、`[链接](https://...)`）与**行内 LaTeX 公式**（`$…$` / `\(…\)`），由 KaTeX 同步渲染，在画布卡片、详情顶栏、邻接胶囊和搜索结果标题统一生效。
- **必须主动使用 LaTeX**：凡 `title` 或 `summary` 出现数学变量、上下标、希腊字母、分数、求和/积分、向量/矩阵、集合、复杂度或简短关系式，**直接写成行内 LaTeX**（如 `$O(n \log n)$`、`$\nabla L(\theta)$`、`$P(A \mid B)$`、`$\hat{y}=\sigma(Wx+b)$`），**不要退化为纯 ASCII 或零散 Unicode 近似写法**（如 `O(n log n)`、`x^2`、`a_i`、`alpha`、`>=`、`Σ`）。
- **仅限行内语法**：`title` 与 `summary` 严禁使用块级公式 `$$…$$` / `\[…\]`、标题 `#`、列表、表格或 `dsh-plot`；长推导与独立块公式写入 `<nodeId>.md` 正文。
- **行内公式防踩坑**：`$…$` 首尾不得紧贴空格（写 `$x_i$`，勿写 `$ x_i $`）；闭合 `$` 后不可紧跟数字或 `$`；勿用反引号包裹公式（反引号内按行内代码原样显示）；普通美元金额用 `\$` 转义。

### 2.2 节点正文（`<nodeId>.md`）与可检验写作

- 完整定义、推导过程、接口契约、约束条件、独立公式（`$$…$$`）、示例与图表写入 `<nodeId>.md`（原生 Markdown，无需 JSON 转义）。内容足够才建笔记，不填占位章节。
- 正文公式保留适用条件、符号定义与必要单位；行内用 `$…$`，独立长公式用独占成行的 `$$…$$`。章节按主题自然组织（职责、接口、规则、推导、示例、注意事项等），保留已有作者顺序，不强行套用课程模板。不确定结论标明待核实，不编造来源、事实或资源路径。
- **禁止空泛套话**：`summary` 与笔记正文严禁使用“了解 XX / 理解原理 / 掌握用法 / 负责相关处理 / 进行下一步”等不可检验的空话：
  - **架构节点**：写明**核心职责**、接口与上下游边界/**失效约束**；
  - **流程节点**：写明**触发条件**、处理动作与**分支判据**/产出；
  - **学习与知识节点**：写明核心机制边界与**可观察的检验标准**（例如能自行推导结论或排查某类典型错误）。

### 2.3 多层子图、分组与单页可读性

- **单页上限≠全图上限（支持多层子图下钻）**：默认每个**单个视图**最多 20 个显示节点（按单个视图节点数计数，同页各 `group` 合计），这**只是单页画布的可读性上限，绝不是整张思维导图的总节点上限**。整张导图总节点数与下钻层数无固定上限；**严禁为了凑少节点而删减知识点、跳过公式推导或把多个独立概念硬合并成一个节点**。单页放不下就拆进子图（`-> sub:<子图ID>`），子图仍放不下则继续拆成**子图的子图**（总览 → 子图 → 子图的子图……）。用户明确要求同页展示时按要求组织。
- **子图节点自带详情**：带子图的节点**单击打开详情面板**，双击卡片或点击详情面板顶部「**进入子图** →」才下钻；模块总览、背景边界、核心结论或数据图表可直接写入子图所属节点的 `<nodeId>.md`，不必把父节点强行复制到子图画布。
- **分组规范**：总览视图与各层级子图都应按模块、步骤或主题用 `### group` 分区，避免把整页节点堆在无分组状态；确实无归属的零散节点用 `### ungrouped`。
- **跨视图复用**：同一对象跨视图出现时在后续视图写 `- @<nodeId>` 复用节点 ID、正文与 `childViewId`。已有子图优先扩展；共享子图的父视图归属（`parent: ...`）固定，不因其他入口出现而改写。

### 2.4 连线依据与起始节点独立性自检

- 关系必须有内容依据，方向由起点指向终点：`->`（`dependency`）表达前置、依赖或主流程；`..>`（`supplement`）表达补充或对比。同组、同级或位置相邻不构成关系依据。`: 标签` 通常省略，仅在分支条件或标题无法说明关系时填写。关系允许成环；两端点必须都出现在当前视图。
- **起始节点独立性自检**：生成或扩展后逐一核对无前置（**入度为 0**）的节点，确认其是**独立入口**、前置在范围外还是漏连真实依赖。允许多个合理起始节点并存；严禁为了凑“**唯一根节点**”或把画布连满而在并列模块间**编造 `dependency`**。
- `category` 与 `icon` 使用现有枚举并在全图保持同类一致。

## 3. 轻量 Markdown DSL 语法与新建流程

所有新建与结构更新统一使用**轻量 Markdown DSL**（工具自动推导 `occurrences`、`relationIds`、关系 ID 与多层子图双向指针，并编译校验为正式 `map.json`；严禁行内传输大 JSON 或批量行内正文）：

```markdown
# 梯度下降与损失优化

## view overview | 总览视图
### group g1 | 1. 目标函数与更新 [blue]
- loss [formula] 损失函数 $L(\theta)$ -> sub:loss-detail | 度量预测偏差，回归常用 $\frac{1}{n}\sum (y_i - \hat{y}_i)^2$，分类常用**交叉熵**
- step [arrows] 参数更新 $\theta_{t+1}$ | 沿负梯度迭代 $\theta_{t+1} = \theta_t - \eta \nabla L(\theta_t)$，由学习率 $\eta$ 控制步长，对应 `optimizer.step()`
### edges
- loss -> step : 提供梯度方向

## view loss-detail | 损失函数内部子图
### group g2 | 1. 正则化约束 [sage]
- l2 [formula] $\lVert w \rVert_2^2$ 权重衰减 | 加入惩罚项 $\lambda \|w\|_2^2$ 抑制过拟合，等价于给梯度叠加 $2\lambda w$
- @step
### edges
- l2 ..> step : 叠加衰减梯度
```

### 语法要点

- **视图**：首个 `## view <id> | <标题>` 为根视图。子图可通过父节点 `-> sub:<childViewId>` 自动绑定双向指针，也可在子图头写 `(of <nodeId>)` 或 `(parent: <parentViewId>, center: <nodeId>)`；多层下钻只需在子图节点继续挂 `-> sub:<下级子图ID>`。
- **分组**：`### group <id> | <编号>. <标题> [category]` 或 `### group <id> | <编号> | <标题> [category]`；零散节点用 `### ungrouped`。
- **节点**：`- <nodeId> [<icon>, <category>] <标题> [-> sub:<childViewId>] [| <摘要>]`。省略 `category` 继承分组颜色（未分组默认 `blue`）；省略 `icon` 带子图默认 `layers`，否则 `book`。多行摘要在下方写缩进 `  > <续行>`。跨视图复用写 `- @<nodeId>`。
- **`|` 转义规则（区分 `title` 与 `summary`）**：`title` 中未转义的 `|` 会切分出 `summary`，且解析器会把 `title` 里的 `\|` 反转义为单个 `|`——因此**标题的 LaTeX 公式内绝对值、范数或条件竖线一律改用 `\lvert…\rvert`、`\lVert…\rVert`、`\mid`**（普通文本竖线写 `\|`）；而 **`summary` 位于首个 `|` 之后，不做 `\|` 反转义**，可直接书写 `$|x|$`、`$\|x\|$`、`$P(A \mid B)$`。
- **连线**：在视图末尾 `### edges` 下写 `- [<relId?>] <fromId> -> <toId> [: <label>]`（`dependency`）或 `..>`（`supplement`）；两端点须均在本视图内。

### 新建步骤（两步最稳）

1. **先建骨架**：调用 `atlas_create({ operationId: "...", dsl: "..." })`。
   - 工具自动创建 `dsh-knowledge-maps/.drafts/YYYYMMDD-<导图主题简名>/`，将 `dsl` 存为 `map.atlas.md` 并建好空 `notes/` 目录，同时校验并落盘正式导图，返回 `mapId`、`fingerprint`、`draftDir`、`notesDir`。
   - 若 DSL 有语法或结构错误，工具**零正式写入**，返回带精确行号的诊断与 `draftFile` / `notesDir`。只需局部修改 `draftFile` 中出错的行，再用**同一个 `operationId`** 调用 `atlas_create({ operationId, dslFile })` 重试，切勿整份重写 `dsl`。
2. **批量提交节点正文**：把有价值的节点正文、推导公式与 `dsh-plot` 写入 `notesDir/<nodeId>.md`（原生 Markdown，禁止 0 字节或纯空白 `.md` 文件），调用 `atlas_apply({ mapId, expectedFingerprint, operationId: "...", notesDir })` 一次提交（若建图前已在合规草稿目录写好笔记，也可在 `atlas_create` 时一并传 `notesDir`）。

大材料需分批时，每次提交语义完整的结构并说明剩余范围，不把概览声称为全量完成。

## 4. 局部修改、草稿边界与删除保护

- **草稿目录强规范**：所有传给工具的 `dslFile` 和 `notesDir` 必须位于当前工作区的 `dsh-knowledge-maps/.drafts/YYYYMMDD-<导图主题简名>[-n]/` 下，禁止路径越界、符号链接或 UUID / 随机乱码子目录名。**严禁用通用文件工具直接读写 `dsh-knowledge-maps/<mapId>/` 正式目录**；`.drafts/` 仅放临时草稿且由工具忽略，无需手动删除。
- **仅改节点正文**：`atlas_read` 取得目标节点最新正文与 `fingerprint`，保留未要求改动的段落，将更新后的完整正文写入 `<suggestedDraftDir>/notes/<nodeId>.md`（未涉及节点无需放文件，原正文保留），调用 `atlas_apply({ mapId, expectedFingerprint, operationId, notesDir })`。
- **结构修改（节点/标题摘要/子图/分组/连线）**：在 `atlas_read` 返回的 `dsl` 基础上局部增改，调用 `atlas_apply({ mapId, expectedFingerprint, operationId, dsl, notesDir? })`（自动落盘草稿并计算最小差异，未改节点正文与手动坐标完全保留，旧格式同事务静默升级；报错时只改返回的 `draftFile` 再用 `dslFile` 重试）。
- **显式清空正文与删除保护**：**严禁写入空 `.md` 清空正文**，确需清空时须通过 `removeNoteIds: ["node-a"]` 显式声明。若变更会删除节点、视图、分组、出现位置、关系、图块或清空正文，`atlas_apply` 会返回 `preview_required`（附 `draftFile` / `notesDir`）；随后使用同一 `expectedFingerprint` 与完全一致的 `dslFile` / `notesDir` / `removeNoteIds` 调用只读 `atlas_preview` 核对 `removals` 并取得 `previewToken`，再携带 `previewToken` 调用 `atlas_apply`（DSH 宿主模式另需用户授权）。预览本身不代表已保存。
- **DSH 侧栏右键正文位置引用定点插入**：用户带「正文位置」引用明确要求插入单个公式或图表时，先 `atlas_read` 核对目标节点与最新 `fingerprint`，再将原 `anchor` 传给 `atlas_apply` 的 `insertNote: { nodeId, anchor, kind, markdown }`（与 `dsl` / `dslFile` / `notesDir` / `removeNoteIds` 互斥）。`kind` 为 `inline_formula`、`display_formula` 或 `plot`，`markdown` 仅含一项完整内容（行内公式优先 `\(...\)`，独立公式用独立块，图表用带新且唯一 ID 的 `dsh-plot` 围栏）。定位失败时保留现有正文并请用户重新选点，**不得用 `notesDir` 整篇覆盖绕过定位错误**。仅收到引用或用户只提问时不写入。
- **按图表引用修改**：先 `atlas_read` 重读目标节点并按图块 ID 和引用快照核对；目标图块已变化或找不到时说明情况并请用户重新引用。
- 精确排布、背景尺寸与对齐等未开放工具的操作，如实说明边界，不用重建对象或生成坐标冒充完成。

## 5. 节点笔记图块（原生 SVG `dsh-plot`）

当用户要求绘图，或材料含清晰函数关系、真实数值对比/趋势/分布/占比且配图能明显提升可读性时，在目标节点正文插入顶层 `dsh-plot` 围栏（首行三个反引号接 `dsh-plot`，末行三个反引号，中间只放合法 JSON，前后留空行）。由插件原生 SVG 渲染，自动适配亮/暗主题与悬停读数。**结构、架构、流程、时序与实体关系优先用主画布和子图节点表达，不生成 Mermaid 代码块或外部图库代码。**

- **函数图**（`function`）：`{"version":1,"id":"quadratic","kind":"function","title":"二次函数","series":[{"expression":"x^2"}]}`。1–3 条式子（各 ≤256 字符，`label` 可选）；支持 `x`、`pi`/`e`、四则、显式乘号 `*`、括号、幂 `^` 与 `sin`/`cos`/`tan`/`sqrt`/`abs`/`exp`/`ln`（弧度制）；`xRange`/`yRange` 默认 `[-5,5]`，须为严格递增有限数对。
- **柱状/折线/面积图**（`bar` / `line` / `area`）：`{"version":1,"id":"counts","kind":"bar","categories":["甲","乙"],"series":[{"label":"计数","unit":"次","values":[0,3]}]}`。1–3 系列，每系列 1–100 个等长值（`null` 表缺值，`0` 为已知值）；`bar` 必给等长 `categories`，`line`/`area` 可省 `categories` 按 1 起的序号绘制。
- **散点图**（`scatter`）：`{"version":1,"id":"corr","kind":"scatter","xLabel":"时间","yLabel":"误差","series":[{"label":"样本","unit":"ms","points":[[1,12],[2,8]]}]}`。1–3 系列，每系列 1–200 对有限数 `[x,y]`；`xRange`/`yRange`、`xLabel`/`yLabel`、`unit` 可选。
- **饼图/环形图**（`pie` / `donut`）：`{"version":1,"id":"share","kind":"donut","unit":"%","items":[{"label":"计算","value":60},{"label":"通信","value":40}]}`。1–12 项非负数值且至少一项 `> 0`；`unit` 可选。
- 保留原单位和真实数据，缺数据时说明或向用户确认，不推测编造数值。图块 ID 在单篇笔记内唯一，修改保留原 ID。

## 6. 侧栏交互提示（指导用户操作时参考）

- 单击任意节点（含子图节点）打开右侧详情面板；带子图节点双击卡片或点击面板顶部「进入子图 →」下钻。
- 点击详情底部「复制内容」旁的「编辑」进入原位编辑：标题、摘要和正文均支持原位改 Markdown 与公式（光标进入显示源码，离开恢复排版），自动保存并支持 `Ctrl+Z` / `Ctrl+Y`。
- 编辑态可直接拖动图片、用把手拖动图表调整位置或删除；上传图片与导出离线 HTML 通过侧栏界面完成；已有图片路径按原引用保留。
- 请 AI 定点补充内容时，引导用户在编辑态正文右键选「添加图表/公式」或在块间空白选「添加此位置到正文」，或对已有图表右键加入引用，再写明需求手动发送。

## 7. 枚举速查与错误处理

- **ID**（节点 / 视图 / 分组 / 关系 / `operationId`）：`^[A-Za-z0-9_-]+$`，同类对象内唯一；改标题不改身份。
- **`category`**：`blue` / `sage` / `plum` / `gold` / `terra`。
- **`icon`**：`book` / `atom` / `layers` / `branch` / `target` / `spark` / `flask` / `check` / `alert` / `formula` / `link` / `grid` / `idea` / `arrows`。
- **连线**：`->`（`dependency`） / `..>`（`supplement`），允许成环。
- **幂等与异常**：
  - `expectedFingerprint` 原样用本次读取值；`version_conflict` / `cursor_expired` 时重读再评估，不盲目覆盖。
  - `operationId` 在完全相同请求重试时保持不变，参数或版本变化时换新 ID，不因响应不确定而换新 ID 重复创建。
  - `invalid_data` 按诊断与行号修草稿；`permission_denied` / `approval_required` 如实报告，不换工具绕过；`failed_rolled_back` 表示本次未保存；`recovery_required` 时停止写入并保留诊断交用户确认，不自动执行恢复。
  - 创建失败回退和占位清理由插件负责，不扫描或删除正式地图目录与事务文件。`atlas_list.incompleteCreates` 是未完成创建记录而非可读地图；仅用户明确要求清理时调用 `atlas_cleanup_create` 并由宿主授权，不在新建成功后顺便清理。`create_discarded` 时停止重试旧 ID，待用户重新要求建图后再用新 ID。

## 8. 提交前复核与交付反馈

- **提交前自检**：复核每个新建或扩展视图的节点数（单视图默认 ≤20）、各视图连线端点均在本视图内、入度为 0 的节点合理、节点标题与摘要中的数学表达均已使用规范行内 LaTeX 且无块级语法、无空泛套话。
- **只用已注册的 6 个工具**：工具不可用时说明未保存并可提供内容方案；不生成 HTML/CSS/SVG 模板、坐标或恢复资料，不要求读取界面原型。
- **按工具结果反馈**：成功时简述地图标题、`mapId`、本次变化；新建或重组完成后另说明本图**覆盖范围**、刻意未纳入的外部范围及推荐的**默认阅读起点**节点。AI 生成内容**不代表待核实事实已确认**。失败、预览或分批未完成时如实说明。保存成功后插件负责刷新与打开目标图；被问及验收时说明 atlas 工具可核对结构、正文和提交结果，侧栏交互、自动保存及离线呈现以实际操作观察为准。
````

### MCP 通路开篇替换段落原文（`src/server/prompts/authoring.ts:43-44`）

```text
通过当前工作区绑定的思维导图 MCP 工具（`atlas_list` / `atlas_read` / `atlas_create` / `atlas_preview` / `atlas_apply` / `atlas_cleanup_create`）创建、读取和维护地图。收到用户的导图任务后按以下规则执行；仅询问能力或尚未给出具体任务时，简短说明可新建、补充或修改导图，等待具体需求，不创建空图。
```

---

## 3. 对外暴露的 6 个工具定义与 Schema 原文

### 3.1 工具名称、描述与 MCP Annotations（`src/server/tools/engine.ts:80-117`）

```ts
export const ATLAS_TOOLS: readonly AtlasToolDef[] = [
  {
    name: 'atlas_list',
    schema: listSchema,
    description: '列出当前工作区有效思维导图（自动忽略 .drafts/ 草稿目录）。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_read',
    schema: readSchema,
    description: '只读读取思维导图：返回实时转译的轻量 Markdown DSL、分页笔记、稳定版本指纹与建议草稿目录；沿 nextCursor 读取剩余笔记。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_create',
    schema: createSchema,
    description: '创建通用思维导图：传轻量 Markdown DSL（自动存为 .drafts/YYYYMMDD-<主题>/map.atlas.md 并建 notes/ 目录）或已修正的 dslFile；节点长正文通过 notesDir 原生 Markdown 文件提供。',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_preview',
    schema: previewSchema,
    description: '只读预览轻量 DSL、notesDir、removeNoteIds 或 insertNote 变更及删除影响，不写盘，返回 previewToken。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_apply',
    schema: applySchema,
    description: '条件提交最小变更（支持 dsl 自动建草稿、dslFile、notesDir、removeNoteIds 或侧栏右键 insertNote），默认在同一次原子事务中静默升级旧格式。删除须先经 atlas_preview 取得 previewToken；相同请求重试复用 operationId。',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'atlas_cleanup_create',
    schema: cleanupCreateSchema,
    description: '用户要求清理时，清理 atlas_list.incompleteCreates 中的指定记录并作废原创建请求。拒绝完整地图、未知内容、活动事务与 .drafts/ 目录。',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
] as const
```

### 3.2 Zod 参数校验 Schema 原文（`src/server/tools/schemas.ts:38-81`）

```ts
// 统一对外 6 工具 schema（DSH 与 MCP 共用）
export const listSchema = z.strictObject({})

export const readSchema = z.strictObject({
  mapId: idSchema,
  nodeIds: z.array(idSchema).optional(),
  viewIds: z.array(idSchema).optional(),
  query: z.string().optional(),
  cursor: z.string().optional(),
})

export const createSchema = z.strictObject({
  operationId: idSchema.describe('本次创建的幂等操作 ID（同请求重试保持不变）'),
  dsl: z.string().min(1).optional().describe('轻量 Markdown DSL 结构文本（与 dslFile 二选一）；工具会自动存为 .drafts/YYYYMMDD-<主题>/map.atlas.md 并建好 notes/ 目录'),
  dslFile: z.string().min(1).optional().describe('位于 dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径（与 dsl 二选一，校验失败修复草稿后传此项重调）'),
  notesDir: z.string().min(1).optional().describe('可选：位于 dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/ 内的原生 Markdown 笔记目录路径（按 <nodeId>.md 读取，禁止空文件）'),
})

export const insertNoteSchema = z.strictObject({
  nodeId: idSchema,
  anchor: noteAnchorSchema,
  kind: noteInsertKind,
  markdown: z.string().min(1).max(136 * 1024),
})

export const previewSchema = z.strictObject({
  mapId: idSchema,
  expectedFingerprint: z.string().min(1),
  dsl: z.string().min(1).optional().describe('可选：修改后的轻量 Markdown DSL 文本（与 dslFile 二选一；本工具只读不落盘）'),
  dslFile: z.string().min(1).optional().describe('可选：位于 .drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径'),
  notesDir: z.string().min(1).optional().describe('可选：位于 .drafts/YYYYMMDD-<主题>/ 内的局部节点笔记目录路径'),
  removeNoteIds: z.array(idSchema).optional().describe('可选：显式清空正文的节点 ID 列表'),
  insertNote: insertNoteSchema.optional().describe('可选（与 dsl/dslFile/notesDir/removeNoteIds 互斥）：仅用于 DSH 侧栏右键正文位置引用定点插入单个公式或图表'),
})

export const applySchema = previewSchema.extend({
  operationId: idSchema.describe('本次变更的幂等操作 ID（同请求重试保持不变）'),
  previewToken: z.string().min(1).optional().describe('可选：存在删除影响时须提供 atlas_preview 返回的预览令牌'),
})

export const cleanupCreateSchema = z.strictObject({
  mapId: idSchema,
  operationId: idSchema,
})
```

附：`idSchema`（`src/shared/validate-map.ts:5-7`）与 `noteAnchorSchema` / `noteInsertKind`（`src/shared/note-position.ts:9-23`）原文：

```ts
export const idSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/, '身份只能包含字母、数字、下划线或短横线')
```

```ts
const sha = z.string().regex(/^[a-f0-9]{64}$/)
const offset = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const base = { version: z.literal(1), mapId: idSchema, nodeId: idSchema, noteDigest: sha }
export const noteAnchorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('start') }),
  z.strictObject({
    ...base, version: z.literal(2), kind: z.literal('gap'), offset,
    previousBlockDigest: sha.nullable(), nextBlockDigest: sha.nullable(),
  }),
  z.strictObject({
    ...base, kind: z.literal('block'), blockStart: offset, blockLength: offset.positive(),
    blockDigest: sha, clickOffset: offset, previousBlockDigest: sha.nullable(), nextBlockDigest: sha.nullable(),
  }),
])
export const noteInsertKind = z.enum(['inline_formula', 'display_formula', 'plot'])
```

### 3.3 MCP 暴露 JSON Schema 原文（`src/mcp/schema.ts:12-104`）

```ts
const ID_STRING = { type: 'string' }

const INSERT_NOTE_SCHEMA = {
  type: 'object',
  description: '可选（与 dsl/dslFile/notesDir/removeNoteIds 互斥）：仅用于 DSH 侧栏右键正文位置引用定点插入单个公式或图表',
  properties: {
    nodeId: ID_STRING,
    anchor: { type: 'object', description: '用户正文位置引用 anchor 对象' },
    kind: { type: 'string', enum: ['inline_formula', 'display_formula', 'plot'] },
    markdown: { type: 'string', minLength: 1 },
  },
  required: ['nodeId', 'anchor', 'kind', 'markdown'],
  additionalProperties: false,
}

const UNIFIED_TOOL_SCHEMAS: Record<AtlasToolName, JsonSchemaObject> = {
  atlas_list: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  atlas_read: {
    type: 'object',
    properties: {
      mapId: ID_STRING,
      nodeIds: { type: 'array', items: ID_STRING },
      viewIds: { type: 'array', items: ID_STRING },
      query: { type: 'string' },
      cursor: { type: 'string' },
    },
    required: ['mapId'],
    additionalProperties: false,
  },
  atlas_create: {
    type: 'object',
    properties: {
      operationId: { type: 'string', description: '本次创建的幂等操作 ID（同请求重试保持不变）' },
      dsl: {
        type: 'string',
        description: '轻量 Markdown DSL 结构文本（与 dslFile 二选一）；工具会自动存为 .drafts/YYYYMMDD-<主题>/map.atlas.md 并建好 notes/ 目录',
      },
      dslFile: {
        type: 'string',
        description: '位于 dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径（与 dsl 二选一，校验失败修复草稿后传此项重调）',
      },
      notesDir: {
        type: 'string',
        description: '可选：位于 dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/ 内的原生 Markdown 笔记目录路径（按 <nodeId>.md 读取，禁止空文件）',
      },
    },
    required: ['operationId'],
    additionalProperties: false,
  },
  atlas_preview: {
    type: 'object',
    properties: {
      mapId: ID_STRING,
      expectedFingerprint: { type: 'string', minLength: 1 },
      dsl: { type: 'string', description: '可选：修改后的轻量 Markdown DSL 文本（与 dslFile 二选一；本工具只读不落盘）' },
      dslFile: { type: 'string', description: '可选：位于 .drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径' },
      notesDir: { type: 'string', description: '可选：位于 .drafts/YYYYMMDD-<主题>/ 内的局部节点笔记目录路径' },
      removeNoteIds: { type: 'array', items: ID_STRING, description: '可选：显式清空正文的节点 ID 列表' },
      insertNote: INSERT_NOTE_SCHEMA,
    },
    required: ['mapId', 'expectedFingerprint'],
    additionalProperties: false,
  },
  atlas_apply: {
    type: 'object',
    properties: {
      mapId: ID_STRING,
      expectedFingerprint: { type: 'string', minLength: 1 },
      operationId: { type: 'string', description: '本次变更的幂等操作 ID（同请求重试保持不变）' },
      previewToken: { type: 'string', description: '可选：存在删除影响时必填，取自 atlas_preview' },
      dsl: { type: 'string', description: '可选：修改后的轻量 Markdown DSL 文本（与 dslFile 二选一；非只读模式自动存为草稿）' },
      dslFile: { type: 'string', description: '可选：位于 .drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径' },
      notesDir: { type: 'string', description: '可选：位于 .drafts/YYYYMMDD-<主题>/ 内的局部节点笔记目录路径' },
      removeNoteIds: { type: 'array', items: ID_STRING, description: '可选：显式清空正文的节点 ID 列表' },
      insertNote: INSERT_NOTE_SCHEMA,
    },
    required: ['mapId', 'expectedFingerprint', 'operationId'],
    additionalProperties: false,
  },
  atlas_cleanup_create: {
    type: 'object',
    properties: {
      mapId: ID_STRING,
      operationId: ID_STRING,
    },
    required: ['mapId', 'operationId'],
    additionalProperties: false,
  },
}
```

---

## 4. 工具返回结构与错误负载（实证汇总）

依据 `src/server/tools/engine.ts`：

| 工具 | 成功返回字段 |
| --- | --- |
| `atlas_list` | `{ status: 'success', maps: [{ id, title }], diagnostics, incompleteCreates }` |
| `atlas_read` | `{ status: 'success', mapId, title, dsl, notes: Record<nodeId, string>, fingerprint, notesTotal, nextCursor: string \| null, suggestedDraftDir }`（每页固定最多 `10` 条笔记） |
| `atlas_create` | `{ status: 'success', operationId, mapId, affectedIds, draftDir, notesDir, summary, fingerprint }`（`mapId` 由 `operationId` 确定性哈希派生：`map-` + 32 位十六进制） |
| `atlas_preview` | `{ status: 'preview', previewToken, affectedIds, removals: string[], noChange?: true, summary }`（`previewToken` 内存中 TTL 为 15 分钟、最多缓存 128 条，绑定工作区 + `mapId` + `fingerprint` + 编译后规范化变更哈希） |
| `atlas_apply` | `{ status: 'success', operationId, mapId, affectedIds, fingerprint, noChange?: true, draftDir?, notesDir?, summary }` |
| `atlas_cleanup_create` | `cleanupCreate` 返回清理状态 |

失败时统一抛出 `AtlasToolError`，序列化为 JSON 字符串：
```json
{
  "status": "<errorCode>",
  "message": "<中文诊断>",
  "diagnostics": [{ "path": "...", "code": "...", "message": "..." }],
  "draftDir": "（传行内 dsl 时附带）",
  "draftFile": "（传行内 dsl 时附带）",
  "notesDir": "（传行内 dsl 时附带）"
}
```

常见 `status` 错误码：`invalid_data`、`path_outside_map`、`resource_too_large`、`too_large`、`version_conflict`、`cursor_expired`、`invalid_cursor`、`preview_required`、`approval_required`、`permission_denied`、`operation_conflict`、`map_deleted`、`create_discarded`、`unknown_directory`、`failed_rolled_back`、`recovery_required`、`session_unavailable`、`storage_failure`。

---

## 5. DSH 侧栏发给模型的引用序列化原文格式

当用户在 DSH 侧栏选中节点、选文、图块或右键正文位置插入引用时，模型在对话上下文中实际收到的文本由 `src/client/reference-source.ts:50-59` 生成：

```ts
export function serializeReference(ref: string): string {
  const s = decodeReference(ref)
  const plot = s.kind === 'plot' ? `，图块 ${s.plotId}` : ''
  const anchor = s.anchor ? '\n正文位置 anchor：' + JSON.stringify(s.anchor) : ''
  const text = s.kind === 'plot' ? `图块内容快照：${s.plotContent}` : s.text
  return `来源：${s.mapTitle} / ${s.nodeTitle}（地图 ${s.mapId}，节点 ${s.nodeId}${plot}）\n${text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')}${anchor}`
}
```

四类引用对应效果：
- **节点引用（`node`）**：`来源：<mapTitle> / <nodeTitle>（地图 <mapId>，节点 <nodeId>）` + 节点标题/摘要引用块。
- **选文引用（`selection`）**：同上前缀 + 选中正文片段引用块。
- **图块引用（`plot`）**：`来源：<mapTitle> / <nodeTitle>（地图 <mapId>，节点 <nodeId>，图块 <plotId>）` + `> 图块内容快照：<canonicalJson>`。
- **正文位置引用（`note-position`）**：同上前缀 + 带 `▏` 插入标记的上下文预览（来自 `captureNoteAnchor` / `captureNoteGap`）+ 末行 `正文位置 anchor：<JSON>`，该 JSON 原样作为 `atlas_apply.insertNote.anchor` 回传。
