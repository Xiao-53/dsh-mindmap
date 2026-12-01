# Interface Contract: 新版 `/mindmap` Skill 与双通路提示词契约

**Feature**: `017-skill-constraint-sensors`  
**Source of Truth**: `src/server/prompts/SKILL.md` → `src/server/prompts/authoring.ts` → `src/server/prompts/register.ts` & `src/mcp/server.ts`

## 1. Frontmatter 门禁契约

| 字段 | 约束 | 校验方式 |
|---|---|---|
| `name` | 固定为 `mindmap` | `host-contract.test.ts` 精确断言 |
| `description` | 非空且长度 `<= 450` 字符（安全低于 DSH `500` 字符目录截断线）；前 220 字符内必须覆盖核心操作（创建/读取/演进/修改）、行内公式/原生图表与主要题材（知识体系、论文长文、系统架构、业务流程、对比选型） | `host-contract.test.ts` 长度与关键词断言 |
| `whenToUse` | 保留简短兼容触发说明（含“思维导图”及引用局部修改触发语） | `host-contract.test.ts` 断言 |

## 2. 双通路单段开篇复用契约

- `SKILL.md` 正文第一段必须为纯导语段落，紧接 `\n\n## 1. `。
- `authoring.ts` 保持以首个 `\n\n` 替换开篇生成 `externalMindmapInstructions`，确保 DSH `/mindmap` 与 stdio MCP（`initialize.instructions`、`prompts/get`）共享 100% 相同的 8 个核心章节。

## 3. 正文 8 节信息架构与必须保留的安全/质量命题

1. **§1 任务快速路由**：先判意图不擅自写盘；新建无需先 `atlas_list`；读取/修改不假设模型知道侧栏当前打开或选中对象；按需翻页 `nextCursor`；报错按行号修草稿不搜源码。
2. **§2 先诊断再建模（6 类内容自适应原型积木）**：学科理论、论文长文、系统架构、流程/状态/排障、多方案对比选型（禁并列方案串联 `->`）、局部演进与重组；禁止三段式套壳分组名。
3. **§3 跨题材强下限（四选一落位 + 引擎物理对齐）**：
   - 四选一落位（8–16 舒适区 / 20 上限 / 25 寻优阈值；每组 2–6 节点、单组最多 3 列；子图 `>= 4` 节点、父节点正文写总览不重复入子图、已有子图优先扩展；`@id` 跨视图复用）；
   - 物理不变量（分组声明序即阅读流；236px 窄卡标题 4–12 字 / 摘要 20–55 字且同排均衡；单节点总度数 `<= 5`、入度 0 自检；91px 列距短边标签省略或 2–6 字；零空话可检验写作）。
4. **§4 视觉语义编码、正文三级梯度与 `dsh-plot` 触发边界**：5 色组色继承 + 例外高亮；14 图标逐卡语义选配；行内 Markdown/LaTeX 规范（无块级语法、`$` 防踩坑）；正文 L1/L2/L3 梯度（原生 GFM 不依赖固定中文框标题）；`dsh-plot` 二分触发边界（解析函数图可主动绘，统计图缺真实数据严禁编造）+ 顶层无空行护栏 + 7 种图型契约。
5. **§5 正反微对照（3 组）**：卡片文案零空话与公式、选型 `..>` 与短边胶囊、标题 `\lVert` 替代与顶层 `dsh-plot`。
6. **§6 轻量 Markdown DSL 语法与两步建图**：1 份完整双视图示例（可被 `parseAtlasDsl` 与 `mathMarkup` 无错解析）+ 速查 + 两步建图流程。
7. **§7 局部修改、软告警分级处置与安全异常协议**：草稿目录强边界、局部改图保留未改段落与图片引用、`removeNoteIds` + `atlas_preview` → `previewToken` → `atlas_apply`、`insertNote` 互斥与不覆写边界、**软告警分级处置（P0 静默故障立刻轻量自修最多 1 轮，P1/P2 按需优化并尊重用户显式例外）**、幂等与错误码边界、`atlas_cleanup_create` 边界、侧栏引导边界。
8. **§8 提交前自检与交付反馈**：6 项提交前自检清单；保存成功后插件自动刷新打开目标图；简述标题/`mapId`/变化，新建或重组说明覆盖范围、刻意未纳入边界与推荐阅读起点；诚实声明待核实事实与人工观察边界。
