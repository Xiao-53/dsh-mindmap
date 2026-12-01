# Phase 0 Research: 新版 Skill 分级约束与工具层确定性软告警闭环

**Feature**: `017-skill-constraint-sensors`  
**Date**: 2026-12-01

## 1. DSH 宿主技能目录与双通路同源复用机制

- **Decision**: 将核心能力与 5 类主要适用题材压缩至 `src/server/prompts/SKILL.md` frontmatter 的 `description` 前 150 字符内（硬上限 `<= 450` 字符），保留精简 `whenToUse`；正文保持单段开篇 + `\n\n## 1.` 结构，直接复用 `src/server/prompts/authoring.ts` 的 `externalMindmapInstructions` 首段替换逻辑。
- **Rationale**:
  - 源码核对 `src/server/prompts/register.ts` 与 `src/server/prompts/authoring.ts`：`registerAuthoring` 将 `mindmapDescription`、`mindmapWhenToUse`、`mindmapAuthoring` 注册到 DSH；`src/mcp/server.ts` 将 `externalMindmapInstructions` 与 `mindmapDescription` 暴露给外部 stdio MCP 客户端。
  - 依据研究报告对 DSH `dsh-tool-skill` 的调研，宿主向模型渲染技能目录时丢弃 `whenToUse` 并在 500 字符处截断 `description`。将完整触发信号前置进 `description` 并在 `tests/integration/host-contract.test.ts` 增加 `mindmapDescription.length <= 450` 断言，可彻底防止未来编辑越线。
- **Alternatives considered**:
  - 为 DSH 与外部 MCP 维护两份独立提示词文件：被拒，容易造成规则漂移，违背单源维护原则。

## 2. 新版 SKILL.md 信息架构、公式还原与既有安全命题保留

- **Decision**: 以研究报告 4.2 节候选草案为蓝本重写 `src/server/prompts/SKILL.md`，完成三项工程收口：
  1. 完整还原 `.docx` 导出时被 Word OMML 转换丢弃的所有行内/块级 LaTeX 定界符与公式（如 `$…$`、`\(…\)`、`$$…$$`、`$O(n \log n)$`、`$\nabla L(\theta)$`、`$L(\theta)$`、`$\frac{1}{n}\sum (y_i - \hat{y}_i)^2$`、`$\theta_{t+1} = \theta_t - \eta \nabla L(\theta_t)$`、`$2\lambda w$`）；
  2. 补回基线版 3 条易遗漏的微约束：不假设模型知道侧栏当前打开或选中的对象、已有子图优先扩展（对应 `candidate.ts` 禁止直接覆写 `childViewId`）、保存成功后插件自动刷新并打开目标图；
  3. 融入澄清确认的软告警分级处置规则：收到 `P0` 静默故障软告警（`indented_dsh_plot` / `invalid_katex_syntax`）立刻执行最多 1 轮轻量自修；收到 `P1`/`P2` 软告警按需优化并尊重用户显式例外。
- **Rationale**:
  - 保持注意力前移（前 60% 聚焦题材诊断积木、物理版面法则、分层落位、视觉与多模态表达、正反微对照，后 40% 高密度压缩 DSL 速查、安全边界与自检），同时满足 `tests/integration/host-contract.test.ts` 对 DSL 示例解析与行内公式的自动化校验。
- **Alternatives considered**:
  - 直接原样粘贴旧版全部 131 行并在末尾追加新规则：被拒，会突破 IFScale 并行指令舒适区并稀释核心创作约束注意力。

## 3. 服务端 KaTeX 同步校验与纯共享质量引擎分层

- **Decision**: 在 `src/shared/map-quality.ts` 沉淀纯函数形态的确定性质量分析与度量引擎（零文件系统与宿主依赖），复用 `src/shared/note-markdown.ts` 与 `src/shared/note-math.ts`；在 `src/server/tools/warnings.ts` 封装面向 `AtlasToolEngine` 的增量范围裁剪、优先级排序与 12 条上限截断逻辑；离线体检脚本 `scripts/eval-mindmap.mjs` 直接复用 `src/shared/map-quality.ts`。
- **Rationale**:
  - 核对 `package.json` 与 `scripts/build.mjs`：`katex`（`0.19.1`）已位于 `dependencies`，`lib/index.js` 配置 `packages: 'external'`，且 `src/shared/note-math.ts` 调用 `katex.renderToString` 不依赖浏览器 DOM，因此在 DSH 服务端宿主和独立 Node stdio MCP 进程中均可直接毫秒级同步校验公式。
  - 将纯算法放进 `src/shared/map-quality.ts` 使工具层软告警与离线 Tier 1/Tier 3 体检脚本共享同一套口径（缩进图块检测、公式检测、视觉宽度计算、拓扑与分组健康统计），消除两套逻辑漂移风险。
- **Alternatives considered**:
  - 把检测代码直接塞进 `src/server/tools/engine.ts` 与 `candidate.ts`：被拒，`engine.ts` 已有 781 行，且离线脚本无法直接复用其中逻辑。
  - 引入外部 Markdown/AST 校验库：被拒，违反宪章最小实现原则，现有 `marked` 与 `katex` 已完全足够。

## 4. `indented_dsh_plot` 静默退化检测算法（零误报外层代码块）

- **Decision**: 实现轻量逐行围栏状态机扫描原始 Markdown 正文，跳过顶层外层非 `dsh-plot` 代码围栏（```` ``` ```` 或 `~~~`）内部的所有文本；在非外层代码块区域中，识别所有剥离前导空白及引用符 `>` 后匹配 `/^\x60{3,}dsh-plot[ \t]*$/` 的围栏起始行，将非顶层（或未被 `notePlots(markdown)` 捕获的）候选围栏判定为 `indented_dsh_plot`。
- **Rationale**:
  - 源码核对 `src/shared/note-markdown.ts`（第 94–95 行）：`plotBlock` tokenizer 在 `tokens !== this.lexer.tokens` 时直接 `return`，导致任何缩进在列表项或位于 `>` 引用块内的 ```` ```dsh-plot ```` 围栏被 `marked` 静默解析为普通代码块，`notePlots()` 返回空数组且 `validateCandidatePlots()` 不报错。
  - 单纯用正则全局匹配 ```` ```dsh-plot ```` 会误伤普通演示代码块（例如 ```` ````markdown\n```dsh-plot\n... ````）；通过 25 行左右的围栏状态机跳过外层代码块即可实现低成本零误报。
- **Alternatives considered**:
  - 修改 `note-markdown.ts` 允许列表/引用内解析 `dsh-plot`：被拒，变更前端编辑器与锚点定位契约风险过高，不符合本轮最小改动边界。

## 5. 视觉等效宽度估算（防公式卡片误报）

- **Decision**: 在 `src/shared/map-quality.ts` 实现 `visualCharWidth(text: string): number`：
  1. 先将行内 Markdown 链接 `[label](url)` 折叠为 `label`，去除加粗/斜体/删除线/行内代码定界符；
  2. 对行内公式（`$...$` 与 `\(...\)`），剥离定界符，将常见展示指令（`\frac{a}{b}` → `a/b`、`\sqrt{x}` → `√x`、排版修饰 `\left`/`\right`/`\text`/`\mathrm`/`\mathbf`/`\mathcal`/`\mathbb` → 空、其余单命令如 `\alpha`/`\nabla`/`\theta`/`\sum`/`\lVert` → 1 个窄字符占位）归一化并去掉 `{}`/`^`/`_`；
  3. 按字符视觉宽度求和：CJK 汉字与全角标点计 `1.0`，ASCII 字母数字与半角符号计 `0.5`，连续空白折叠计 `0.5`。
- **Rationale**:
  - 核对 `src/shared/layout.ts`（`CARD_WIDTH = 236`、`stepX = nb.width + 91`）与 `NodeCard.tsx`：窄卡与 91px 列间距对真实渲染宽度敏感，但若按原始字符串长度度量，规范 LaTeX 如 `$\theta_{t+1} = \theta_t - \eta \nabla L(\theta_t)$` 源码长达 46 字符而视觉仅约 12 汉字宽，必然触发大量误报。
- **Alternatives considered**:
  - 直接用 `text.length` 统计：被拒，严重惩罚主动使用规范 LaTeX 的卡片，与新版 Skill 目标冲突。

## 6. 局部更新增量作用域、两步建图豁免与告警上限截断

- **Decision**:
  - **增量作用域**：基于 `AtlasToolEngine` 已经计算好的 `computedChanges`（原子变更列表）与入参模式（`create` / `structural` / `notes_only` / `insert_note`）推导本次触及集合（`touchedNodeIds`、`touchedNoteNodeIds`、`touchedViewIds`、`touchedGroupKeys`、`touchedRelationIds`）：
    - `atlas_create`：全量运行适用传感器；其中 `subgraph_parent_missing_note` 仅在携带 `notesDir` 时启用（豁免两步建图第一步仅传 `dsl` 建骨架）；
    - 局部结构修改/预览（`dsl` / `dslFile`）：P0 仅检查 `touchedNodeIds` 的标题/摘要与 `touchedNoteNodeIds` 的正文；P1/P2 仅检查 `touchedViewIds`、`touchedGroupKeys`、`touchedNodeIds`、`touchedRelationIds`；
    - 纯正文修改/清空（`notesDir` / `removeNoteIds`）与定点插入（`insertNote`）：不跑 P1 结构与 P2 卡片/边标签告警；仅检查 `touchedNoteNodeIds` 的 P0 内容/公式传感器，以及带子图父节点缺正文检查——其中若本次为首批批量提交正文（`snapshot.notes` 原本全空，或 `notesDir` 一次提交 `>= 2` 篇节点笔记），则检查全图带子图父节点以兜住两步建图第二步遗漏的父节点正文；单节点微调或清空正文则仅检查本次触及的节点。
  - **排序与上限截断**：按 `P0 → P1 → P2` 稳定排序；当总数 `> 12` 时保留全部 `P0` 条目，低优先级条目截取至总上限 `12`（若 `P0` 本身超过 12 条则全部保留），并附带 `warningsTruncated: number` 标明被省略条数；零告警时完全省略 `warnings` 与 `warningsTruncated` 字段。
  - **幂等重放一致**：在 `engine.ts` 构造 `result` 后（`tx.commit` 之前）附着 `warnings` / `warningsTruncated`，使 `tx.replay` 天然返回完全一致的告警负载。
- **Rationale**:
  - 兼顾两步建图第二步的真实遗漏拦截与历史旧图单节点微调的零刷屏体验，且完全复用 `engine.ts` 既有 `computedChanges` 与事务重放机制。
- **Alternatives considered**:
  - 纯正文批次永远只查 `touchedNodeIds` 的缺正文：被拒，会导致两步建图第二步（`atlas_apply({ notesDir })`）遗漏未创建 `.md` 的带子图父节点时无法告警。
