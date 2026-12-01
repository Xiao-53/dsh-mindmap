# dsh-mindmap 数据模型、轻量 DSL 编译器与校验边界实证

> **文档职责**：基于源码实证梳理插件的存储结构、数据模型、轻量 Markdown DSL 编译器与所有扩展能力，明确划分**技术硬边界（代码拒绝）**与**自由表达空间（代码放行，由 Skill 治理）**。
> **核心源码依据**：
> - `src/shared/map-types.ts`、`src/shared/validate-map.ts`、`src/shared/validate-layout.ts`
> - `src/shared/dsl.ts`、`src/shared/draft-paths.ts`、`src/server/tools/draft-storage.ts`
> - `src/server/tools/engine.ts`、`src/server/tools/candidate.ts`、`src/server/tools/schemas.ts`
> - `src/shared/note-markdown.ts`、`src/shared/note-math.ts`、`src/shared/note-plot.ts`、`src/shared/plot-expression.ts`、`src/shared/note-position.ts`、`src/shared/legacy-migrate.ts`、`src/client/note-rich-text.ts`

---

## 1. 工作区存储布局与草稿区边界

### 1.1 目录结构

```text
dsh-knowledge-maps/
├── library.json                           # 插件维护的单层文件夹/排序/回收站索引（模型不可读写）
├── .drafts/                               # 模型可写的临时草稿区（工具列图自动忽略）
│   └── YYYYMMDD-<可读主题简名>[-n]/
│       ├── map.atlas.md                   # 轻量 Markdown DSL 草稿
│       └── notes/
│           └── <nodeId>.md                # 节点原生 Markdown 正文草稿（禁止空文件）
└── <mapId>/                               # 正式地图目录（禁止模型用通用文件工具直接读写）
    ├── map.json                           # 地图结构（schemaVersion: 1）
    ├── layout.json                        # 插件自动维护的几何布局（schemaVersion: 1 | 2）
    ├── notes/<nodeId>.md                  # 节点详情正文（按需创建）
    ├── assets/<uuid>.image.json           # 侧栏上传的 base64 图片资产（PNG/JPEG/WebP）
    └── .transactions/                     # 原子事务与失败回退记录
```

### 1.2 草稿区硬校验规则（`src/shared/draft-paths.ts` & `src/server/tools/draft-storage.ts`）

| 约束项 | 硬边界规则 |
| --- | --- |
| 根目录位置 | `dslFile` 与 `notesDir` 必须位于 `<workspaceRoot>/dsh-knowledge-maps/.drafts/<subdir>/...` 内，拒绝路径穿越 `..`、协议前缀及任何符号链接 |
| 子目录命名 | 必须匹配 `^(\d{8})-(.+?)(?:-([2-9]\d{0,3}))?$`；前 8 位为合法公历日期；主题名 1–40 字符，禁止 Windows 保留名（`CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`） |
| 反随机乱码检查 | 拒绝包含 UUID、长度 `>= 12` 的纯十六进制段、或长度 `>= 16` 且同时含字母数字的疑似随机串 |
| 笔记文件命名 | `notesDir` 仅读取顶层 `*.md`，文件名去后缀必须匹配 `^[A-Za-z0-9_-]+$`；大小写不敏感去重；对应节点必须存在于地图中 |
| 禁止空笔记文件 | 任何 `content.trim().length === 0` 的 `.md` 文件都会触发 `invalid_data`（`empty_note_file`）拒绝；清空正文只能通过 `removeNoteIds` |
| 容量硬上限 | 单份 `dsl` / `dslFile` ≤ **16 MiB**；单份节点笔记 ≤ **4 MiB**；单次 `notesDir` 合计 ≤ **48 MiB**；单张内联图片 ≤ **8 MiB**；单图内联图片总预算 ≤ **20 MiB**；单份 `dsh-plot` JSON ≤ **128 KiB**；单次 `insertNote.markdown` ≤ **136 KiB** |

---

## 2. 核心数据模型（`map.json`）

源码位于 `src/shared/map-types.ts` 与 `src/shared/validate-map.ts`，所有对象均为 `z.strictObject`（不允许未知字段）：

| 实体 | 字段与类型 | 说明与约束 |
| --- | --- | --- |
| `KnowledgeMap` | `schemaVersion: 1`, `id`, `title`, `rootViewId`, `nodes[]`, `views[]`, `relations[]` | `id` 与目录名一致；由 `atlas_create` 按 `operationId` 派生 `map-<32hex>` |
| `KnowledgeNode` | `id`, `title`（非空 trim）, `summary`（字符串，可为空）, `category`, `icon`, `notePath?`, `childViewId?` | 全图唯一节点池；同一节点跨视图共享 `title`/`summary`/`notePath`/`childViewId` |
| `View` | `id`, `title`, `parentViewId: string \| null`, `centerNodeId?`, `groups[]`, `occurrences[]`, `relationIds[]` | 有且仅有 1 个 `parentViewId === null` 的根视图；其余视图父级链必须到达根视图且无环 |
| `Group` | `id`, `title`, `number: string`, `category` | `id` 在所属视图内唯一；**数组顺序即画布展示顺序** |
| `Occurrence` | `nodeId`, `groupId?` | 节点在视图中的出现位置；**同视图内不可重复出现**；`groupId` 必须属于当前视图 |
| `Relation` | `id`, `fromNodeId`, `toNodeId`, `type: 'dependency' \| 'supplement'`, `label?` | 全图唯一关系池；视图通过 `relationIds` 引用；**允许成环（包括自环）** |

全量合法枚举：
- **ID 正则**：`/^[A-Za-z0-9_-]+$/`
- **`category`（5 项）**：`blue` | `sage` | `plum` | `gold` | `terra`
- **`icon`（14 项）**：`book` | `atom` | `layers` | `branch` | `target` | `spark` | `flask` | `check` | `alert` | `formula` | `link` | `grid` | `idea` | `arrows`
- **`Relation.type`（2 项）**：`dependency`（DSL `->`） | `supplement`（DSL `..>`）

---

## 3. 轻量 Markdown DSL 编译器实证（`src/shared/dsl.ts`）

模型不直接编写 `map.json`，而是编写轻量 Markdown DSL，由 `parseAtlasDsl` 解析编译，`formatAtlasDsl` 反向转译（`atlas_read` 返回），`diffMapToChanges` 计算最小变更并交给内部 `candidate()` 执行。

### 3.1 完整语法与默认推导规则

| 语法元素 | 语法格式 | 编译器自动行为 / 边界 |
| --- | --- | --- |
| 地图标题 | `# <地图标题>` | 全文至多出现 1 次；若省略，自动取首个视图的 `title` |
| 可选首部 | `operationId: <id>` | 仅允许在首个 `## view` 之前（工具参数另有 `operationId`） |
| 视图声明 | `## view <id> \| <标题>` 或 `## view <id> <标题>`，末尾可选 `(of <nodeId>)` 或 `(parent: <viewId\|null>, center: <nodeId>)` | 首个视图为 `rootViewId`（`parentViewId: null`）；其余视图若未显式写 `parent:`，依次按“节点 `-> sub:` 所在视图 → `centerNodeId` 首次出现视图 → 根视图”自动推断 `parentViewId` |
| 分组声明 | `### group <id> \| <编号>. <标题> [category]` 或 `### group <id> \| <编号> \| <标题> [category]` 或 `### group <id> \| <标题> [category]` | 省略 `[category]` 默认 `blue`；省略编号按视图内分组序号自动递增 `1, 2, ...`；支持 `.` 或 `、` 分隔编号 |
| 无分组声明 | `### ungrouped` | 退出当前分组，后续节点 `groupId` 为 `undefined` |
| 新节点定义 | `- <nodeId> [<icon>, <category>] <标题> [-> sub:<childViewId>] [\| <摘要>]` | `[...]` 内 `icon` 与 `category` 可任意顺序、可只写其一或全省略；**省略 `category` 继承当前 `group.category`（无分组默认 `blue`）**；**省略 `icon` 时若带 `-> sub:` 默认 `layers`，否则默认 `book`** |
| 多行摘要 | 紧跟节点定义行下方写 `  > <续行>`（空续行写 `  >`） | 拼接为带 `\n` 的 `summary`；不可悬空出现在非节点行后 |
| 跨视图复用 | `- @<nodeId>` | 在当前视图（及当前分组）新增一条 `occurrence`，复用节点全部属性与正文；目标节点必须在全 DSL 中某处被定义（允许先引用后定义，解析完所有行后统一核验） |
| 连线区块 | `### edges`（别名 `### relations`）下写 `- [<relId>?] <fromId> -> <toId> [: <label>]` 或 `..>` | `->` 编译为 `dependency`，`..>` 编译为 `supplement`；省略 `[relId]` 时自动生成 `<from>-to-<to>` 或 `<from>-sup-<to>`（冲突加 `-2` 后缀）；Diff 更新时若省略 `[relId]` 但四元组 `(from, to, type, label)` 与既有关系一致，自动复用原 ID 避免误报删除 |
| 注释与空行 | 空行与单行 `<!-- ... -->` | 自动忽略 |

### 3.2 关键语法陷阱：`title` 与 `summary` 的 `|` 转义不对称

见 `src/shared/dsl.ts:91-108, 378-408`：
- 解析器通过 `findUnescapedPipe` 找到第一个未转义的 `|` 将节点行切成 `head`（含 `title`）与 `summary`。
- `head` 部分会调用 `unescapePipe`（把 `\|` 还原为 `|`）；**`summary` 部分不做 `unescapePipe`**。
- **直接后果**：
  - 在 `title` 中若写 LaTeX 范数 `$\|w\|_2$`，`\|` 会被 DSL 反转义为 `|`（破坏 LaTeX 范数语法），而写 `$|x|$` 的 `|` 会直接被误切为 `summary` 分隔符！因此 `title` 内绝对值/范数/条件竖线**必须**写 `\lvert…\rvert`、`\lVert…\rVert`、`\mid`。
  - 在 `summary` 中可直接写 `$|x|$`、`$\|w\|$`、`$P(A \mid B)$`，无需转义。

### 3.3 Diff 与删除保护机制（`diffMapToChanges` + `candidate`）

- 修改已有导图时，根视图 ID（`rootViewId`）**禁止变更**（见 `dsl.ts:684`）。
- 仅传 `notesDir` 时，**只更新目录中出现的文件对应节点**，未出现节点的正文 100% 保留。
- 任何导致以下实体减少的操作都会被归入 `removals[]`，在 `atlas_apply` 中触发 `preview_required`，必须先走只读 `atlas_preview` 取得 `previewToken`（DSH 模式另弹窗请求用户授权）：
  - 删除节点、视图、分组、出现位置、关系、图块（包括按 ID 消失或无效图块减少），或清空既有节点正文（`removeNoteIds`）。
- 已有 `childViewId` 的节点若要删除或改绑子图，`diffMapToChanges` 会自动按“先解除原关联 → 再重绑/删节点”排序；但若要删除一个仍被某个节点通过 `childViewId` 指向的视图而未同时断开节点关联，会校验失败。
- **既有布局保护**：结构变更仅在 `views[].groups` 或 `views[].occurrences` 成员集合变化时调用 `fillLayout` 增量补位并清理失效记录，**保留所有已有节点坐标（含 `manual: true`）与既有分组外框**。

---

## 4. 技术硬边界 vs. 软表达空间对照表

这是新版 Skill 设计最核心的边界地图——明确哪些问题代码已经兜底、哪些问题完全依赖 Skill 约束：

| 维度 | 技术硬边界（代码校验，违反直接报错拒绝） | 自由表达空间（代码完全不拦截，全靠 Skill 治理） |
| --- | --- | --- |
| **规模与层级** | 至少 1 个视图；视图父级必须无环且连通根视图；每个视图内节点/分组/关系 ID 不可重复 | **单视图节点数无硬校验**（“≤20”纯靠 Skill）；**全图节点数、视图数、下钻深度、分组数量、单组节点数均无硬校验**；空视图、空分组、全无分组均合法 |
| **节点文本** | `title` 去首尾空白后非空；`summary` 为任意字符串（可为空字符串 `""`） | **`title` / `summary` 字符长度、行数、是否含空泛套话、是否使用行内 Markdown/LaTeX 均无硬校验**；`summary` 留空也合法 |
| **视觉属性** | `category` 须在 5 色枚举内；`icon` 须在 14 图标枚举内 | 颜色分配策略（同组同色/按角色着色/全图单色）、图标语义映射、组内是否混色均无硬校验 |
| **关系与拓扑** | 关系端点节点必须存在且同时出现在引用该关系的视图内；`type` 须为 `dependency` 或 `supplement` | **视图 0 条边（完全孤立）或全互联（完全图）均合法**；任意长度环路、双向边、自环均合法；`label` 长度无硬校验；孤立入度 0 节点数无硬校验 |
| **子图与复用** | 节点 `childViewId` 与视图 `centerNodeId` 必须严格一对一双向一致；子图不能被多个不同节点同时拥有 | 子图内是否包含父节点本身（可含可不含）；哪些节点适合跨视图 `- @<nodeId>` 复用；父节点正文与子图内部节点的职责边界 |
| **节点正文** | 禁止写入 0 字节或纯空白 `.md` 文件；单文件 ≤ 4 MiB；若含新增/修改的 `dsh-plot`，图块 JSON 必须合法且同笔记内 ID 唯一 | **哪些节点写正文、哪些节点不写正文**（零正文导图完全合法）；正文结构、章节标题、篇幅、是否使用表格/代码块/公式/图表均无硬校验 |
| **行内/块级公式** | `insertNote` 定点插入时会用 KaTeX 校验公式可渲染且不破坏周围块结构；**普通 `atlas_create` / `atlas_apply` 不校验 KaTeX 语法**（坏公式在前端以红色原文 `.note-math-invalid` 降级显示） | 是否主动用 LaTeX 替代 ASCII 数学式、是否避免 `$ x $` 空格踩坑、公式是否有符号说明与适用条件 |
| **原生 SVG 图表** | 严格校验 `version: 1`、`id` 正则、7 种 `kind` 各自字段与数量上限、表达式词法/嵌套 ≤32 层、同笔记内 ID 唯一；新增/修改坏图块阻止提交 | **何时应该配图、选哪种图型、数据是否真实不编造**；以及注意：**缩进在列表或引用块内的 `dsh-plot` 不会被识别为图块（静默变成普通代码块，不报错！）** |

---

## 5. 富文本、LaTeX、正文渲染与 `dsh-plot` 能力实证

### 5.1 行内 Markdown 与 KaTeX 渲染规则（`src/shared/note-markdown.ts` & `note-math.ts` & `InlineRichText.tsx`）

- **生效位置**：画布卡片 `title` 与 `summary`、右侧详情顶栏标题与摘要、邻接胶囊 `NeighborPills`、搜索结果标题（统一由 `InlineRichText` + `lexInlineNote` 同步渲染，SSR 离屏测量同步生效）。
- **行内支持元素**：`**粗体**`、`*斜体*`、`~~删除线~~`、`` `行内代码` ``、`[链接](https://...)`（画布卡片内渲染为样式化文本不跳转，详情顶栏可点击）、`<br>` 换行、行内 LaTeX（`$...$` 与 `\(...\)`）、转义美元 `\$`。
- **行内公式词法硬限制**（`inlineFormula`，`note-markdown.ts:19-33`）：
  1. 必须单行（在首个 `\n` 截断，最大扫描 8194 字符）；
  2. `$...$` 起始 `$` 后**不能紧跟 `$` 或空白**，闭合 `$` 前**不能紧跟空白**，闭合 `$` 后**不能紧跟数字或 `$`**（如 `$x$2` 或 `$a$$b$` 会失败）；`\(...\)` 无首尾空格限制；
  3. 带标点金额（如 `$100，`）自动跳过不作公式；
  4. 非独立段落中的 `$$` 按普通文本保留；反引号 `` `$x$` `` 内按代码原样显示。
- **KaTeX 渲染配置**（`src/shared/note-math.ts`）：
  - `tex.length <= 4096`、`throwOnError: true`、`trust: () => false`（禁止 `\href` / `\htmlClass` 等需 trust 的命令）、`maxExpand: 200`、`maxSize: 20`、`macros: {}`（不支持自定义宏，单式内 `\def`/`\newcommand` 受限）。
  - 渲染失败时界面展示红色原式并提示 `公式无法预览`。

### 5.2 节点正文 Markdown 实际渲染能力（`src/client/note-rich-text.ts` & `NodeEditor.tsx`）

> **重要纠偏（避免脱离源码误判）**：仓库中 `src/client/render-note.tsx` 虽然存在一段早期代码（对 `## 公式` / `## 示例` / `## 提醒` 加 `.formula` / `.example-card` / `.note-card` 样式），但**当前在线详情与离线导出的主渲染链路（`NoteInspector` → `NodeEditor` → `ReadNoteBody`）统一调用 `loadRichNote`（`src/client/note-rich-text.ts`）**，不再对特定中文章节标题施加特殊色块样式。新版 Skill **不应**误导模型为了触发特殊框样式而硬凑 `## 核心理解` / `## 学习提醒` 等固定章节名。

`loadRichNote`（及编辑态 CodeMirror 6 实时预览）实际支持的正文 Markdown 能力：
- **标题**：H1–H6（视觉层级：`h1` 15px、`h2` 14px、`h3–h6` 13px，均采用蓝灰强调色 `#4c656e` / 暗色 `#8cb4c2`）；
- **段落与行内**：粗体、斜体、删除线、行内代码、硬换行（GFM `breaks: true`，单回车即换行）；
- **列表**：无序列表、有序列表、GFM 任务列表 `- [ ]` / `- [x]`（渲染为 `☐` / `☑`）、嵌套列表；
- **引用与分隔线**：`blockquote`（左侧竖线灰底文字）、`hr`；
- **代码块**：围栏代码块（带 `pre > code`，自动换行 `white-space: pre-wrap`）；
- **GFM 表格**：支持列对齐，外包 `.note-table` 自动横向滚动，适配窄侧栏；
- **公式**：行内 `$…$` / `\(...\)` 与块级 `$$…$$` / `\[…\]`（块级公式单行或独占起止行，不可跨空行或标题/代码围栏，上限 24,576 字符，超宽可横向滚动）；
- **链接与图片**：仅允许 `http://`、`https://`、`mailto:`、`#` 外链（其余本地非图片链接降级为普通文本）；本地图片仅支持 `assets/` 内的图片资产（由用户在侧栏上传，模型不生成图片编码）；
- **安全性**：原始 HTML 标签永远作为纯文本转义输出，不提供 HTML 注入。

### 5.3 原生 SVG `dsh-plot` 图块完整能力实证（`note-plot.ts` & `plot-expression.ts` & `NotePlot.tsx`）

- **围栏位置硬约束**（`note-markdown.ts:92-130`）：必须是**顶层块**（`tokens === this.lexer.tokens`），缩进在列表项或引用块内的 ```` ```dsh-plot ```` 会被 lexer 忽略并退化为普通文本代码块；围栏内**不能有空行**（遇到空行会提前截断报“图块缺少结束围栏”）。
- **字段规范与上限**：
  - 公共字段：`version: 1`、`id`（匹配 `idSchema`，**单篇笔记内唯一**）、`title?`（≤120 字符，无控制字符）。
  - 所有短文本字段（`title`、`label`、`unit`、`categories[]`、`xLabel`、`yLabel`）均受 `shortText` 限制：非空 trim、≤120 字符、不含控制字符或行分隔符。
  - 7 种图型汇总：

| `kind` | 数据结构与容量上限 | 渲染特性与边界 |
| --- | --- | --- |
| `function` | `series` 1–3 条，每条 `{ expression (1–256字符), label? }`；`xRange?`/`yRange?` 默认 `[-5, 5]`（严格递增） | 支持变量 `x`、常数 `pi`/`e`、运算符 `+ - * / ^`（必须显式 `*`）、括号（嵌套 ≤32 层）及 7 个弧度制函数 `sin/cos/tan/sqrt/abs/exp/ln`；160 初始采样 + 5 级自适应区间细分，自动处理奇点/断点和孤立点；图例自动用 KaTeX 渲染 `y = ...` 数学式；3 条曲线用色+实线/虚线/点线区分 |
| `bar` | **必填** `categories`（1–100）；`series` 1–3 条，每条 `{ label, values (等长 number\|null), unit? }` | 分组圆角渐变柱状图，Y 轴自动含 0；`null` 留空，`0` 绘制基线；X 轴超 6 类目自动抽稀且类目名超 9 字截断（完整值见悬停 Tooltip 与下方可展开「数据表」） |
| `line` | 可选 `categories`（缺省按 `1..N`）；`series` 1–3 条 × 1–100 等长 `number\|null` | `null` 自动断线；≤24 点显示数据点标记（圆/方/菱形区分系列），悬停带竖条高亮与多系列读数 |
| `area` | 同 `line` | Y 轴自动含 0，带垂直渐变半透明面积填充 |
| `scatter` | `series` 1–3 条，每条 `{ label, points: [x,y][] (1–200), unit? }`；可选 `xLabel`/`yLabel`/`xRange`/`yRange` | 支持自动或指定坐标范围；不同系列用圆/方/菱形区分；悬停 22px 半径吸附最近点 |
| `pie` | `items` 1–12 项 `{ label, value (>=0) }`，至少一项 `> 0`；可选 `unit` | 扇区悬停外弹 4.5px 并显示数值与百分比，底部带可展开数据表 |
| `donut` | 同 `pie` | 中央常态显示总计与单位，悬停切换显示该项百分比与标签（超 8 字截断） |

- **渲染容错说明**：`legacy-migrate.ts` 虽包含旧写法兼容（如 `fn`→`function`、尾逗号清理、顶层 `expression` 封装），但 Skill 应始终指导模型直接输出标准 `version: 1` 严格 JSON（尤其注意 `dsh-plot` 围栏内不要写空行）。

### 5.4 正文位置定点插入（`insertNote`）机制（`src/shared/note-position.ts`）

- 与 `dsl`/`dslFile`/`notesDir`/`removeNoteIds` 严格互斥；每次只插入 1 处（`inline_formula` / `display_formula` / `plot`）。
- 支持 3 种锚点：`start`（空正文开头）、`gap`（块间空白处）、`block`（段落文字内部偏移处；若 `kind` 为 `display_formula` 或 `plot` 且点在段落内，自动插到该整段之后）。
- 服务端通过 SHA-256 块摘要精确定位，并用 `mathMarkup` / `noteBlocks` 双向验证插入后不破坏周围 Markdown 块结构；定位失败即拒绝并保留原文。
