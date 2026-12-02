# dsh-mindmap 架构整改与功能演进交接文档

> **生成日期**：2026-12-02  
> **适用场景**：新开独立会话，按专题逐项推进架构深化、缺陷修复、DSL 编译器升级与通用安全 SVG 绘图能力。  
> **配套可视化审核报告（本机临时目录）**：`C:\Users\Xiao\AppData\Local\Temp\architecture-review-20261202-173901.html`

---

## 1. 当前基线与已完成项（#1 已落地）

- **当前版本**：`0.4.9-preview.1`（`package.json` 与 `package-lock.json` 已同步，`lib/` 已通过 `npm.cmd run build` 刷新，**未打包 `.tgz`**）。
- **已完成的 Git 检查点**：
  - `3ee6858` — **已完成 `#1`（`AuthoringPolicy` + 渐进式 Skill + `atlas_guide` + 切断 MCP 全量注入）**：
    - 唯一生效 Skill 目录已收口至 `src/server/prompts/mindmap/`（`SKILL.md` + `references/{create,edit,plots}.md`），已删除旧的 111 行 `src/server/prompts/SKILL.md`。
    - 新增只读工具 `atlas_guide({ topics: ["create" | "edit" | "plots"] })`，DSH 插件（打包内联）与 Stdio MCP（源码实时直读）共用同一实现。
    - `src/mcp/server.ts` 的 `initialize.instructions` 已收窄为 2 行短路由提示，并新增 `--no-instructions` / `ATLAS_NO_INSTRUCTIONS=1` 完全静音开关，彻底切断与外部测试 Skill 的上下文冲突。
    - 新增 `src/shared/authoring-policy.ts`，统一 ID 正则、类别/图标枚举、`GUIDE_TOPICS` 与质量阈值，`src/shared/map-quality.ts` 内部两套宽度阈值已对齐。
    - 已初始化领域词表 `GLOSSARY.md` 与架构决策 `docs/adr/0001-bundled-progressive-skill-via-guide-tool.md`，清理 `docs/mindmap-authoring-prompts.md` 与 `docs/mindmap-storage-format.md` 中的旧 v0.3/v17 漂移内容。
    - 校验状态：`npm.cmd run typecheck` 通过，4 组相关契约与质量测试（29/29）通过；DSH 真机加载与真实模型调用 `atlas_guide` 效果待人工实测。
  - `affc416` — 升级版本号至 `0.4.9-preview.1`，更新 `AGENTS.md` 取消自动 `pack:plugin`（日常仅按需 `npm.cmd run build` 更新 `lib/` 供本地同步，仅用户明确要求时打包）。
- **工作区注意**：`docs/research/` 为用户原有未跟踪目录，提交检查点时**不要**顺手暂存或删除它。

---

## 2. 新会话开发约定与工程原则

新会话开始前请先阅读 `AGENTS.md`、`GLOSSARY.md` 与 `docs/adr/0001-bundled-progressive-skill-via-guide-tool.md`，并遵循以下约束：

1. **设计方法与术语**：沿用 `codebase-design` 词汇（`module`、`interface`、`implementation`、`depth`、`deep`、`shallow`、`seam`、`adapter`、`leverage`、`locality`）；每进入一个候选项，先做简短决策追问（`grilling`）敲定关键取舍再动代码，新术语与不可逆决策及时落入 `GLOSSARY.md` 与 `docs/adr/`。
2. **测试策略（替换而非叠加）**：当一组 shallow module 合并为一个 deep module 后，删除直连内部私有细节或死代码的旧测试，改在深化后的 `interface` 上断言可观测结果。
3. **技术与交付约束（来自 `AGENTS.md`）**：
   - 中文沟通；不额外引入重型图形库或全局状态库。
   - 影响 `src/` 或随包资源的改动完成后执行 `npm.cmd run build` 更新 `lib/`；**不要**自动执行 `npm.cmd run pack:plugin`（除非用户明确要求打包）。
   - 不主动运行浏览器 E2E 检查（除非用户明确要求）。
   - 交付前执行本地 `git commit` 检查点（只暂存本次改动文件，不 `git push`、不打标签），交付时说明未验证项。

---

## 3. 已确认的 4 个高优先级隐蔽 Bug / 风险

| 优先级 | 缺陷 | 定位 | 归属候选项 |
| --- | --- | --- | --- |
| **高（安全盲区）** | `tests/integration/dom.test.ts` 的 XSS 转义与图表测试全打在零生产调用的死文件 `src/client/render-note.tsx` 上，线上与离线 HTML 实际使用的 `loadRichNote`（`src/client/note-rich-text.ts`）缺乏 XSS 自动化测试 | `src/client/render-note.tsx:1-162`、`src/client/note-rich-text.ts:46-212`、`tests/integration/dom.test.ts:53-90` | **#5** |
| **高（并发竞态）** | `edit-service.ts` 单文件快路径写 `layout.json` / `notes/*.md` 时未获取 `.transactions/active.json` 锁，面对 MCP 另一进程并发写时可能先落盘再失败且不回滚；同时 `tools/engine.ts` 写入后从不逐出 `edit-service.ts` 全局内存缓存 | `src/server/edit-service.ts:55-299, 677-720`、`src/server/tools/engine.ts` | **#7** |
| **中（性能/扩展性）** | `atlas_list` 调用 `listMaps` 全量执行 `readSnapshot`（读取工作区每张图的所有笔记与图片字节），仅为了返回 `{ id, title }`；`migrateLegacyMap` 重复执行 5 次全量 `readSnapshot` | `src/server/tools/engine.ts:225`、`src/server/map-files.ts:851-886`、`src/server/edit-service.ts:779-862` | **#7** |
| **中（客户端泄漏）** | `useViewportLayout.ts` 的 `retainedLayouts` 只写不读，关闭侧栏会话时未清理，拖拽中断后会持续挂起 `beforeunload`；离开守卫 `guard()` 只刷新 `EditSession` 而漏刷 `vp.draft` | `src/client/hooks/useViewportLayout.ts:13-70, 136`、`src/client/register-sidebar.tsx:61-63`、`src/client/hooks/useMapDocument.ts:439-453` | **#9** |

---

## 4. 剩余 8 个深化候选项详单（按建议专题分组）

### 专题 A：进一步消除 Skill 摩擦（DSL 编译器与局部编辑）

#### `#2` 合并 DSL 解析、差异推演与诊断为单一深 `ProposalCompiler` Module
- **推荐强度**：`Strong` ｜ **依赖类别**：`in-process`
- **涉及文件**：
  - `src/shared/dsl.ts`（`125-148`, `271-637`, `736-970`）
  - `src/server/tools/schemas.ts`（`12-36`）、`candidate.ts`（`8-110`）、`warnings.ts`（`1-263`）、`engine.ts`（`388-405`, `597-664`, `744-760`）
  - `src/shared/map-quality.ts`（`125-289`, `495-630`）、`src/shared/note-markdown.ts`（`94`）
- **核心问题**：
  1. `findUnescapedPipe` / `unescapePipe`（`dsl.ts:131-148`）不感知 `$...$` / `\(...\)` 数学区间，会错误切分标题中的 `$|x|$` / `$\|w\|_2^2$`，迫使 Skill 专门教模型 `\lvert/\lVert/\mid`。
  2. `parseAtlasDsl` 遇首个语法错误立即抛出，迫使模型多轮串行修错。
  3. 未绑定子图校验在 `dsl.ts`（新建）与 `engine.ts`（修改）重复实现。
  4. DSL 更新已有完整目标图，却绕行 500 行遗留 19-op 链路：`diffMapToChanges` → `changesSchema` → `candidate`（含死 op `insert_note_content`）→ `warnings.ts`（180 行 op switch 且漏判 `delete_view`）。
  5. 缩进的 `dsh-plot` 会绕过硬校验静默落盘，事后仅发非阻塞 `P0` 告警；`invalid_katex_syntax` 缺少文件与精确行号。
- **深化方向**：合并数学感知多错 DSL 解析、直接 `(beforeSnapshot, target)` 差异/删除/受影响范围计算、统一校验与带精确行号的诊断进一个 deep `ProposalCompiler` module；撤除 19-op `diffMapToChanges` 与 `warnings.ts` op 解码链（仅为 `edit-service.ts` 保留最小单节点辅助）。完成后同步删除 `references/create.md` 中的竖线转义补丁说明。
- **已拍板决策**：
  - `indented_dsh_plot` / `invalid_katex_syntax` 等 `P0` 缺陷**保持非阻塞告警**，补齐精确文件与行号，不打断正常落盘。

#### `#3` 深化 LLM 变更与读取 `interface`（视图级局部编辑与协议内化）
- **推荐强度**：`Worth exploring`（**用户已确认纳入本轮范围**，每波独立 Git 检查点） ｜ **依赖类别**：`local-substitutable`
- **涉及文件**：`src/server/tools/engine.ts`（`195-217`, `327`, `348-386`, `508-566`, `761-803`）、`schemas.ts`（`49-76`）、`src/shared/draft-paths.ts`（`34-53`, `97-137`）
- **核心问题**：改单个节点或单个子图也要重发整图 DSL（`atlas_read` 即便传了 `viewIds` 仍回全图 DSL）；删除需 3 轮往返（`apply -> preview_required -> preview -> apply`）；`mapId = hash(operationId)` 与草稿目录启发式正则把持久化细节泄漏给模型。
- **深化方向**：支持视图级局部 DSL 读写（同时保持旧整图调用向后兼容）、可选/自动生成幂等键、`preview_required` 直接附带 `removals` 与 `previewToken`（3 步缩为 2 步），并保留 `notesDir` 批量长文路径。

---

### 专题 B：开放通用安全 SVG 绘图并补齐渲染/安全测试（用户核心诉求）

#### `#5` 统一视觉围栏扫描并删除死代码 `render-note.tsx`（建议与 `#4` 同批先行）
- **推荐强度**：`Strong` ｜ **依赖类别**：`local-substitutable`
- **涉及文件**：
  - `src/client/render-note.tsx`（死代码，1-162）、`src/client/note-rich-text.ts`（生产路径，46-212）、`src/client/components/NodeEditor.tsx`（102-141）
  - `src/shared/note-markdown.ts`（89-131）、`src/shared/legacy-migrate.ts`（540-622）、`src/shared/map-quality.ts`（125-186）
  - `src/client/components/MarkdownNoteEditor.tsx`（1-648）及 `src/client/note-editor-{history,keys,math,position,source,format}.ts`
  - `tests/integration/dom.test.ts`（53-90, 1227）、`tests/support/ui.tsx`（2）
- **核心问题**：
  1. 3 个独立 `dsh-plot` 围栏扫描器均遇空行中断，会直接阻断带空行的多行 SVG 源码。
  2. `render-note.tsx` 零生产调用却承接全部 XSS 与图表 DOM 测试，生产 `loadRichNote` 反而无 XSS 覆盖；`note-rich-text.ts` 残留无用 `dataset.note*` 写入；`MarkdownNoteEditor.tsx` 散落 6 个单调用方小文件且被测试替身为 `<textarea>`。
- **深化方向**：合并 3 份围栏扫描器为支持多行空行视觉围栏并产出缩进诊断的单一 module；删除 `render-note.tsx` 与死 `dataset` 写入，把 XSS 与视觉测试切回生产 `loadRichNote`/`NodeEditor` `seam`；收拢编辑器辅助逻辑。

#### `#4` 建立统一深 `NoteVisual` Module（7 类数据图 + 白名单安全通用声明式 SVG）
- **推荐强度**：`Strong` ｜ **依赖类别**：`in-process`
- **涉及文件**：
  - `src/client/components/NotePlot.tsx`（22-53, 148-914）
  - `src/shared/note-plot.ts`（10-153）、`src/shared/plot-expression.ts`（4-240）、`src/shared/legacy-migrate.ts`（6-23, 138-288）、`src/shared/note-position.ts`（23, 121-126）
  - `src/client/styles/atlas.css`（1235-1328）、`src/client/styles/dark.css`（538-603）、`src/client/export-html.ts`（4-10）、`src/client/offline.tsx`（1-44）
  - `src/server/prompts/mindmap/references/plots.md`
- **核心事实与问题**：
  1. 7 类封闭枚举（`function`/`bar`/`line`/`area`/`scatter`/`pie`/`donut`）硬编码在 6 处 `switch` 中；`note-plot.ts` 与 `legacy-migrate.ts` 存在循环依赖。
  2. `NotePlot.tsx` 在 JS 中硬编码亮暗调色板（`chartTheme(dark)`），导致通用 SVG 无法随 CSS 自动切换暗色主题。
  3. **好消息**：离线 HTML 导出通过 `scripts/build.mjs` 直接打包 React `ReadingPane`（`src/client/offline.tsx`），因此只要在共享 `NoteVisual` module 与薄宿主视图内统一实现，**在线侧栏与离线 HTML 导出自动同步生效**，无需维护第二套渲染器。
- **深化方向**：
  - 将视觉解析、数据图编译与 SVG 净化收口为一个纯 `in-process` deep `NoteVisual` module，外部调用方（Markdown 解析、编辑器拖拽、引用跳转、`insertNote`、侧栏宿主）只依赖统一的 `SafeThemedSvgArtifact`（`id`、`title`、`plainText`、安全 SVG、可选图例/数据表/悬停描述、诊断）。
  - 在该 `seam` 后并列两类内部 `adapter`：
    1. **数据图 `adapter`**：兼容现有全部 7 种 `dsh-plot` 图型及悬停读数/数学采样。
    2. **通用声明式 SVG `adapter`**：允许模型绘制任意结构图、物理示意图、几何图形、内存布局、状态图等，并内置严格安全净化：
       - 严格 XML 解析 + 静态 SVG 标签/属性白名单；
       - 强制剥离 `<script>`、`<foreignObject>`、`<iframe>`、`<image>`、`<animate*>`、`on*` 事件属性、`javascript:`/`data:`/`http(s):` 外部引用（仅允许块内本地 `#id` 引用）；
       - 为每个图块的所有 `id` 与 `url(#...)` 自动加图块前缀命名空间，防同页多张 SVG 的 `<defs>` / marker / 渐变冲突；
       - 强制有限 `viewBox` 与体积/元素数上限；
       - 用 `.dsh-atlas` / `[data-atlas-theme="dark"]` 语义 CSS 变量替代 JS 调色板，让数据图与模型手写 SVG 共享亮暗主题；
       - 若需在通用 SVG 上叠放数学公式，不开放 `<foreignObject>`，改为可选归一化坐标标注经 `mathMarkup()` 渲染为受控 HTML 叠加（或沿用标题/图例 KaTeX）。
  - 同步更新 `src/server/prompts/mindmap/references/plots.md`（或扩充为视觉手册），教模型在“函数/统计数据 → `dsh-plot`”与“示意图/原理图/几何图 → 安全通用 SVG 围栏”之间清晰分流。
- **已确认需求与围栏格式建议**：
  1. **拖拽、右键引用与 `insertNote` 全套复用**：已确认通用 SVG 必须与现有 `dsh-plot` 一样支持拖拽排序、右键引用、定位回跳与 `insertNote`。这通过在 `#5`/`#4` 统一 `VisualBlockToken`（共享 `id`/`title`/源码偏移/安全 SVG 产物 `seam`）实现，**不需要**把 SVG 硬塞进 JSON 字符串。
  2. **强烈推荐独立围栏 ```` ```dsh-svg id="..." title="..." ````（而非 `dsh-plot` JSON 内嵌 `"svg": "<svg...>"`）**：原因在于 SVG 属性充满双引号 `"` 且天然多行，放进 `dsh-plot` JSON 要求模型把每个引号转义成 `\"`、换行写成 `\n`，极易因漏转义导致整块 JSON 解析失败且人工无法直接编辑；而 ```` ```dsh-svg ```` 在共享同一套拖拽/引用/渲染管线的同时，允许直接写零转义、可读可改的原生多行 `<svg viewBox="...">...</svg>`（注：实现时仍可选择让 `dsh-plot` 的 `kind: "svg"` 作为宽松降级或明确提示切用 `dsh-svg`）。
  3. **主题色**：统一暴露一组语义 CSS 变量（如 `var(--atlas-ink)` / `var(--atlas-muted)` / `var(--atlas-accent)` / `var(--atlas-surface)`）与 `currentColor`，亮/暗模式与离线 HTML 自动同步。

---

### 专题 C：双宿主存储去重与并发/缓存收口

#### `#6` 下沉双宿主存储 `seam` 并统一单源 Zod 工具 Schema
- **推荐强度**：`Strong` ｜ **依赖类别**：`ports & adapters`
- **涉及文件**：
  - `src/server/{map-files.ts:80-285, 710-886, library-files.ts:13-75, purge-map.ts:58-77}`
  - `src/server/tools/{storage.ts:8-32, draft-storage.ts:51-256, index.ts:15-70, schemas.ts:39-81}`
  - `src/mcp/{node-storage.ts:176-630, schema.ts:1-108}`
- **核心问题**：存储 `seam` 过高，导致 5 处路径隔离校验与 ~450 行草稿分配（100 次目录探测）、16/4/48/64 MiB 体积上限、BOM 清除、大小写无关 `nodeId` 查重、空笔记校验与旧库抢救在 DSH 与 `node-storage.ts` 间镜像复制；`src/mcp/schema.ts:106` 忽略 Zod 参数返回手抄 `UNIFIED_TOOL_SCHEMAS`，与 `schemas.ts` 漂移。
- **深化方向**：下沉 `seam` 为窄 `WorkspaceFs`（路径隔离 read/stat/list/条件写/条件删），由 DSH `ctx.fs`、Node `node:fs/promises` 与测试 `InMemoryFs` 三个薄 `adapter` 实现；将所有存储业务规则上收至单一 deep `AtlasStorage` module；从单一 Zod 源同时编译 DSH `ParameterSchemaSpec` 与扁平 MCP JSON Schema（无 `$defs`/`oneOf`/`anyOf`，< 2 KB），删除手抄 Schema。

#### `#7` 收拢地图写入、缓存失效与清理为深 `MapRepository`（删死 `saveLayout`）
- **推荐强度**：`Strong` ｜ **依赖类别**：`local-substitutable`
- **涉及文件**：
  - `src/server/{map-service.ts:72-79, 104-417, edit-service.ts:55-299, 485-801, map-files.ts:796-923, recover-map.ts:38-129, purge-map.ts:16-83, cleanup-create.ts:12-62}`
  - `src/server/tools/engine.ts:225`、`src/client/host-adapter.ts:55-60, 170-182`、`src/mcp/node-storage.ts:329-347`
- **核心问题**：14 处手动 `evict*` 仍漏掉 `tools/engine.ts` 写入；快路径绕过 `.transactions/active.json` 存在跨进程写竞态；`atlas_list` 读全图笔记与图片；`migrateLegacyMap` 5 次重读全图；零生产调用的 `saveLayout` / `writeLayout` 横跨 5 个文件。
- **深化方向**：删除死 `saveLayout`/`writeLayout`；收敛读写、事务与并发守卫、单趟迁移、恢复、清理、轻量头列表与自动缓存逐出进单一 deep `MapRepository` module，`map-service.ts` 退为薄 RPC `adapter`。

---

### 专题 D：排版引擎与客户端状态/样式收口

#### `#8` 收窄 `layout.ts` `interface` 并合并循环依赖的边路由 Module
- **推荐强度**：`Strong` ｜ **依赖类别**：`in-process`
- **涉及文件**：
  - `src/shared/{layout.ts:11-58, 650-870, 2010-2633, edge-routing.ts:1-160, edge-geometry.ts:1-180}`
  - `src/client/{components/NodeCard.tsx:6-13, 96, components/MapViewport.tsx:165, animate-ports.ts:6-13}`
  - `tests/shared/{edge-routing.test.ts:1-25, layout-navigation.test.ts:1-12}`
- **核心问题**：`edge-routing.ts` 与 `edge-geometry.ts` 互相循环导入且重复端口/箭头常量；`layout.ts` 导出 27 个零外部调用求解权重并内联一份可能漂移的 220 行代理路由；卡片尺寸字面量（`236`、`130`）泄漏至 React 视图；测试导入 11 个内部私有辅助。
- **深化方向**：合并两份边路由为单一 deep `EdgeRouting` module 并向 `layout.ts` 代理评分共享几何原语；隐藏 `layout.ts` 内部权重并单源导出卡片默认几何；把测试改为在稳定 `interface` 断言可观测结果。

#### `#9` 收敛多 Ref 纠缠的阅读 Hooks 与重叠主题样式表
- **推荐强度**：`Worth exploring`（**用户已确认纳入本轮范围**，每波独立 Git 检查点） ｜ **依赖类别**：`in-process`
- **涉及文件**：
  - `src/client/{AtlasPane.tsx:33-246, 405-676, edit-session.ts:62-527, navigation.ts:1-503, register-sidebar.tsx:61-63}`
  - `src/client/hooks/{useMapDocument.ts:32-556, useReadingNavigation.ts:40-584, useViewportLayout.ts:12-231, useLibraryCatalog.ts:15-258}`
  - `src/client/components/MapScene.tsx:66-98`、`src/client/styles/{atlas.css, prototype.css, dark.css}`
- **核心问题**：`useReadingNavigation` 接收 28 个入参，三个 Hook 通过 8 个可变 Ref 纠缠；存在 3 套拖拽缓冲、只写不读导致 `beforeunload` 泄漏的 `retainedLayouts`、离开守卫漏刷 `vp.draft`、双份 `listing` 抓取；`prototype.css` 覆盖 `atlas.css` 65/112 个类并含 21+ 死 v17 类，`dark.css` 重复 272 条暗色选择器。
- **深化方向**：收敛阅读状态、刷新、`EditSession`、单源拖拽与跳转进框架无关 deep `ReadingController`；清理 `prototype.css` 并把主题颜色抽为语义 CSS Token（可直接为 `#4` 通用 SVG 提供暗色变量）。

---

## 5. 新会话可直接复制的启动提示词

### 推荐：单会话分波多 Agent 协同一次跑完 `#2`–`#9`（`/teamwork`）
> `/teamwork` 请先阅读 `docs/architecture-remediation-handoff.md`、`GLOSSARY.md` 与 `AGENTS.md`。我要你作为主协调者，按“分波隔离工作区子 Agent 并行 + 主协调者逐波合入、跑 `npm.cmd run typecheck`、非 UI 测试与 `npm.cmd run build`、每波完成后执行本地 `git commit` 检查点”的方式完成 `#2`–`#9` 全部整改，全部完成后再统一向我汇报（注意：不要自动执行 `npm.cmd run pack:plugin`，不要暂存 `docs/research/`，不要运行浏览器 E2E，不要 `git push`）。
>
> **分波安排（避免文件硬冲突）**：
> 1. **第 1 波（2 路并行隔离工作区）**：子 Agent 1 负责专题 B（`#5` 统一多行视觉围栏 + 删死 `render-note.tsx` 补生产 XSS 测试 + `#4` `NoteVisual` 通用安全 SVG）；子 Agent 2 负责 `#8`（收窄 `layout.ts` + 合并循环依赖边路由）。主协调者合入、通过验证并做第 1 波 `git commit` 后再进第 2 波。
> 2. **第 2 波（2 路并行隔离工作区）**：子 Agent 3 负责专题 C（`#6` 下沉双宿主存储 `seam` + 单源 Zod Schema + `#7` `MapRepository` 并发锁/缓存逐出/轻量列表/删死 `saveLayout`）；子 Agent 4 负责 `#9`（`ReadingController` + 修复 `retainedLayouts` 泄漏 + 语义化 CSS Token 供 UI 与 SVG 共用）。主协调者合入、验证并做第 2 波 `git commit` 后再进第 3 波。
> 3. **第 3 波（1 路收尾）**：子 Agent 5 负责专题 A（`#2` `ProposalCompiler` 数学竖线感知解析、多错带行号诊断、撤除 19-op 遗留链 + `#3` 视图级局部 DSL 读写、可选幂等键与两步删除确认，并保持旧参向后兼容与更新 `src/server/prompts/mindmap/` 手册）。主协调者合入、全量验证、执行 `npm.cmd run build` 并做最终本地 `git commit`。
>
> **已拍板约束（直接按此执行）**：
> - `#4` 通用 SVG 必须与 `dsh-plot` 共享同一套拖拽、右键引用、定位回跳、`insertNote` 与亮/暗/离线渲染管线；语法采用独立围栏 ```` ```dsh-svg id="..." title="..." ````（零 JSON 转义、支持空行与直接可读可改），并在 `#5` 统一视觉围栏扫描中与 ```` ```dsh-plot ```` 共走同一 `VisualBlockToken` `seam`。
> - `#2` 的 `P0` 缺陷（`indented_dsh_plot`、`invalid_katex_syntax`）保持非阻塞告警，补齐精确文件与行号。
> - `#3` 与 `#9` 均纳入本轮实施，做好每波 Git 检查点并同步更新 `GLOSSARY.md` / `docs/adr/`。

### 备选：单专题独立会话启动词

- **仅专题 B（`#4` + `#5` 通用安全 SVG）**：
  > 请先阅读 `docs/architecture-remediation-handoff.md`、`GLOSSARY.md` 与 `AGENTS.md`，直接推进专题 B（`#5` + `#4`），按文档内已确认方案落地、跑 typecheck/测试/build 并提交本地 Git 检查点。
- **仅专题 A（`#2` + `#3` DSL 编译器与局部编辑）**：
  > 请先阅读 `docs/architecture-remediation-handoff.md`、`GLOSSARY.md` 与 `AGENTS.md`，直接推进专题 A（`#2` + `#3`），按文档内已确认方案落地、跑 typecheck/测试/build 并提交本地 Git 检查点。
