# 正式版本 v0.4.9

2026-12-07，按用户要求构建、打包并发布正式版本 `v0.4.9`。该版本在 `v0.4.8` 基础上整合渐进式 Skill 目录化重构及三波核心架构整改：
- **渐进式 `/mindmap` Skill 目录与 `atlas_guide` 按需手册**：将原单体提示词拆分为精简路由入口 `src/server/prompts/mindmap/SKILL.md` 及分主题手册（`references/create.md`、`references/edit.md`、`references/plots.md`），新增 `atlas_guide` 工具与 `AuthoringPolicy` 单一策略源，关闭外部 MCP 初始化全量正文注入，同时随构建完整内嵌至 `lib/index.js`。
- **安全声明式矢量示意图 `dsh-svg` 与统一 `NoteVisual` 围栏（Wave 1）**：在 7 类原生 SVG `dsh-plot` 数据图基础上新增白名单净化静态矢量图块 `dsh-svg`（自适应亮/暗语义 CSS Token 与离线 HTML 导出，补齐 XSS 净化防护），并收口 `EdgeRouting` 与排版几何实现。
- **存储仓储分层、单源 Schema 与阅读控制器收敛（Wave 2）**：下沉 `WorkspaceFs` 与 `MapRepository` 边界，统一 DSH 与 MCP 7 工具单一 Zod Schema 编译源，收敛前端 `ReadingController` 及语义 CSS Token（`--atlas-*`）。
- **ProposalCompiler、数学感知多错 DSL、视图级局部读写与两步删除确认（Wave 3）**：原生保护数学区间（`$…$`、`\(...\)`）与行内代码内竖线 `|`/`\|` 并支持一次聚合全部带行号诊断；`atlas_read`/`atlas_apply` 支持 `viewIds` 视图级局部读写；删除变更由 `atlas_apply` 直接返回 `preview_required` 附带 `removals` 与可确认 `previewToken`。

正式安装包已通过 Host 和 Client 类型检查（`npm.cmd run typecheck`）、本地构建打包（`npm.cmd run pack:plugin`）及安装包内容/内嵌新版 Skill 核验。`dist/releases/xiao-53-dsh-mindmap-0.4.9.tgz` SHA-256 为 `EDA1A4D300E4C73A4D6A0DA28607D525E26F7E17BEAFB033956E6DF417EBD0AE`。DSH 桌面真机、离线 HTML 人工验收及本轮自动化测试/浏览器 E2E 检查未在本次打包环节执行，待用户真机复核。

[GitHub Release 与安装包](https://github.com/Xiao-53/dsh-mindmap/releases/tag/v0.4.9)

# 正式版本 v0.4.8

2026-12-01，按用户要求构建并打包正式版本 `v0.4.8`。该版本在 `v0.4.7` 基础上整合 `016`–`017` 与 `0.4.8-preview.1`–`0.4.8-preview.5` 的全部演进：
- **高速无感保存与异常自动恢复（016）**：服务端读取并发化与有界缓存（`VerifiedSnapshotEntry` / `MemoryReceiptEntry`）、单文件（`layout.json` 与既有 `notes/<id>.md`）快速条件写零 `.transactions/` 堆积与零回声刷新；同图编辑/拖拽同步响应与后台保存、空标题拦截、`discardLatest` 与 `recoverMap`（合法未完结锁自动自愈、异常锁定单按钮确认解锁）。
- **新版分层约束 Skill 与确定性软告警闭环（017）**：重构 `src/server/prompts/SKILL.md`（frontmatter `description <= 450` 字符并在前 220 字符完整覆盖核心能力与 5 类题材，前置 6 类题材积木、四组张力裁决、236px/91px 物理启发式、正文 L1–L3 梯度、`dsh-plot` 二分边界与软告警处置规则），经 `src/server/prompts/authoring.ts` 与 DSH `/mindmap`、独立 stdio MCP 双通路 100% 同源复用；`atlas_create`、`atlas_preview`、`atlas_apply` 接入 `P0`/`P1`/`P2` 9 项非阻塞软告警与 12 条上限截断（`P0` 全保留），并新增离线体检脚本 `scripts/eval-mindmap.mjs` 与评测基准。
- **连线胶囊行内富文本与 KaTeX 公式渲染**：画布连线关系胶囊与质量宽度估算统一支持行内 Markdown 与行内 LaTeX（KaTeX）公式渲染与自适应明暗样式。
- **工具层结构拦截与落盘回执**：`atlas_create` / `atlas_preview` / `atlas_apply` 新增未绑定非根子图硬拦截（一次定位全部悬空子图）、非法 `notes/` 目标聚合诊断（含视图/分组 ID 误用提示）及正文文件落盘回执。

正式安装包已通过 Host 和 Client 类型检查（`npm.cmd run typecheck`）、7 组核心单测与集成测试（`tests/shared/map-quality.test.ts`、`tests/shared/dsl-and-drafts.test.ts`、`tests/integration/host-contract.test.ts`、`tests/integration/atlas-tools-internal.test.ts`、`tests/integration/mcp-server.test.ts`、`tests/integration/transaction.test.ts`、`tests/integration/map-files.test.ts`，57/57 通过）及本地构建打包（`npm.cmd run pack:plugin`）。`dist/releases/xiao-53-dsh-mindmap-0.4.8.tgz` SHA-256 为 `C545D6DF3394E95E04AC1181DBC0C4D9C38C162CDC98ABD868D0B22F3F1EDDC5`。DSH 桌面真机、离线 HTML 与真实模型 T01–T12 评测人工验收待执行；本轮未运行全库其余 UI/历史测试与浏览器 E2E 检查。

[GitHub Release 与安装包](https://github.com/Xiao-53/dsh-mindmap/releases/tag/v0.4.8)

# 开发候选 0.4.8-preview.2

2026-12-01，完成 017（[新版导图生成 Skill 分级约束与工具层确定性软告警闭环](../../specs/017-skill-constraint-sensors/spec.md)）全部代码、测试与离线评测基准实现：
- **新版分层约束 Skill 与双通路同源**：重构 `src/server/prompts/SKILL.md`（frontmatter `description` 压缩至 `<= 450` 字符并在前 220 字符完整覆盖核心操作与 5 类题材，适配 DSH 宿主 500 字符截断；前置 6 类可混搭题材积木、4 组张力显式裁决、236px/91px 引擎物理对齐启发式、5 色继承与 14 图标语义、正文 L1–L3 梯度、`dsh-plot` 二分边界与 3 组正反微对照；完整保留既有安全边界并加入 `P0` 最多 1 轮自修 / `P1`–`P2` 按需优化规则），经 `src/server/prompts/authoring.ts` 与 DSH `/mindmap`、独立 stdio MCP 双通路 100% 同源复用。
- **共享纯函数质量引擎与 9 项非阻塞软告警**：新建 `src/shared/map-quality.ts` 与 `src/server/tools/warnings.ts`，并在 `src/server/tools/engine.ts` 的 `atlas_create`、`atlas_preview`、`atlas_apply` 返回负载接入可选 `warnings`（含 2 项 `P0`：`indented_dsh_plot`、`invalid_katex_syntax`；4 项 `P1`：`view_node_overflow`、`shallow_subgraph`、`group_density_extreme`、`zero_edge_or_spaghetti`；3 项 `P2`：`edge_label_likely_truncated`、`card_text_imbalance`、`subgraph_parent_missing_note`）。实现视觉等效宽度防公式误报、两步建图第一步豁免、增量作用域收敛、`P0 → P1 → P2` 排序与 12 条上限截断（`warningsTruncated`）、零告警省略及同 `operationId` 幂等重放一致。
- **离线量化体检与 12 题评测基准**：新增零依赖离线脚本 `scripts/eval-mindmap.mjs`（不打入插件产物）与三层漏斗验收文档 `docs/validation/017-skill-eval-rubric.md`（T01–T12 分层题集、Tier 1 门槛、Tier 2 盲评量表与 560px 窄侧栏复核清单、Tier 3 反模板指标）。

### 验证与未验证项
- **已通过（自动化）**：
  - `npm.cmd run typecheck`、`npm.cmd run build`、`npm.cmd run pack:plugin` 通过（预览包白名单仅含 `lib/index.js`、`lib/client.js`、`lib/typert.js`、`cordis.yml`、`package.json`、`LICENSE`/`README` 规则项，不含 `scripts/eval-mindmap.mjs` 与 `docs/validation/`）。
  - `tests/shared/map-quality.test.ts`（7/7）、`tests/integration/host-contract.test.ts`（2/2）、`tests/integration/atlas-tools-internal.test.ts`（14/14）、`tests/integration/mcp-server.test.ts`（5/5）全部通过；全库运行仍包含与 017 无关的 7 项既有历史失败（与 016 基线一致）。
- **待人工验收（真实模型 A/B 与 DSH 560px 窄侧栏，详见 [017 验收基准](017-skill-eval-rubric.md)）**：
  1. T01–T12 十二道分层题的真实模型跨题材 A/B 生成对比与 Tier 2 双序盲评。
  2. DSH Desktop 560px 窄侧栏真机卡片折行、91px 短边胶囊可读性、KaTeX/`dsh-plot` 渲染及 `P0` 自修与显式例外遵从度观察。

[本地预览包](../../dist/previews/xiao-53-dsh-mindmap-0.4.8-preview.2.tgz) · [实现任务清单](../../specs/017-skill-constraint-sensors/tasks.md)

# 开发候选 0.4.8-preview.1

2026-12-01，完成 016（[导图高速无感保存与异常可恢复保障](../../specs/016-fast-resilient-save/spec.md)）全部实现与 Layer 1 自动化验证：
- **服务端读校验极速化与有界缓存**：`createHostFiles` 缓存单次请求固定目录锚点；`readSnapshot` / `readSnapshotWithMeta` 改为并发度 8 读取并采用全文件并发轻量 `port.verify` 复核；引入进程内有界 LRU `VerifiedSnapshotEntry`（上限 16 图）与 `MemoryReceiptEntry`（上限 256 条），`commitEdit` 移除 4 遍冗余全图 `readSnapshot`。
- **单/多文件分层提交与零回声刷新**：纯 `layout.json` 拖拽与纯更新既有 `notes/<id>.md` 走单次原生原子条件写 + 内存回执（零 `.transactions/` 目录堆积）；多文件/新增图片/旧格式迁移维持完整 `Transactions.commit()` 回滚。`watchPaths` 移除 `.transactions` 监听，`op: 'read'` 与 `HostAdapter.readIfChanged` 支持 `ifNoneMatch` 零闪烁跳过自身保存回声。
- **同图非阻塞交互与零死锁逃生**：同图点击/切节点/关详情/按 Esc/点“完成”改为同步 `finishInput()` + 后台 `save()` 即时响应（空标题点“完成”弹提示禁止空命名并留在编辑态），跨图离开与离线 HTML 导出前保留 `guard()`/`flush()`；`useViewportLayout` 与详情抽屉去除纯坐标导致的无效重测/重放；`EditSession` 加固 `errorCode` 与 `discardLatest()`，`SaveStatus` 与离开框按状态隐藏冲突态无效重试并区分资源缺失只读降级。
- **中断自动无损恢复与损坏锁定单点解锁**：新增 `op: 'recoverMap'`（`safe` / `force_unlock`），可写会话读取、保存及 `purgeMap` 遇到合法未完结锁自动无损回退或补齐收尾（0 额外点击）；仅日志损坏或外部冲突返回 `manual_unlock_required` 时，在错误区/`SaveStatus`/`MapLibrary` 诊断行提供单个需确认按钮“解除异常锁定（保留当前磁盘内容）”。

### 验证与未验证项
- **已通过（Layer 1 自动化）**：
  - `npm.cmd run verify:layer1` 通过（Host/Client 构建、TypeScript 类型检查、`--dump-config` 及隔离 DSH Web 启动日志无异常）。
  - 016 新增 8 项集成与故障注入测试（`atlas-tools-internal.test.ts`、`transaction.test.ts`、`map-files.test.ts`、`refresh.test.ts`、`dom.test.ts`）以及 `atlas-tools-internal` + `transaction` + `map-files` 全部 31/31 用例通过。
  - 注：全库历史测试中存在 7 项与本轮改动无关的既有失败（`edge-routing.test.ts:638`、`layout-navigation.test.ts:801/1050`、`refresh.test.ts:64`、`dom.test.ts:29/952/1085`），未在本轮越界改写。
- **待人工验收（DSH 桌面真机，详见 [016 验收指南](../../specs/016-fast-resilient-save/quickstart.md) 第 2 节）**：
  1. 30~60 节点导图连续拖拽 5 个节点并立刻点击其他节点/空白，核对零停顿、无二次重载闪烁与卡片跳动。
  2. 编辑正文后立刻点“完成”切节点，核对瞬时退出编辑态且刷新后无损保留。
  3. 外部并发修改触发版本冲突，核对图内点击零弹窗死循环、隐藏假死重试、“放弃并重载”必成功。
  4. 分别注入合法未完结锁与损坏 `active.json`，核对前者自动自愈直开、后者单按钮确认解锁且不丢正文。
  5. 编辑态清空标题点“完成”，核对明确禁空提示并留在编辑态。

[本地预览包](../../dist/previews/xiao-53-dsh-mindmap-0.4.8-preview.1.tgz) · [实现任务清单](../../specs/016-fast-resilient-save/tasks.md)

# 正式版本 v0.4.7

2026-11-29，按用户要求构建并打包正式版本 `v0.4.7`。该版本在 `v0.4.6` 基础上整合 `0.4.7-preview.1`–`0.4.7-preview.17` 的全部演进：
- **统一轻量 Markdown DSL 与专用草稿区工作流（015）**：DSH 内置 `/mindmap` 工具与外部 Agent 本地 Stdio MCP Server（`scripts/mcp-server.mjs`）统一采用轻量 Markdown DSL 与 `dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/` 草稿工作流；支持实时 DSL 转译、最小差异提交、未改动正文与手动坐标保留、旧格式导图静默原子升级、空笔记误删保护及保留 DSH 侧栏右键定点插入（`insertNote`）。
- **标题摘要行内 Markdown / LaTeX 与 `/mindmap` Skill 升级**：节点标题与摘要在画布卡片、详情顶栏、邻接胶囊与搜索结果中统一渲染行内 Markdown 与行内 LaTeX（KaTeX），支持原位编辑；`/mindmap` 整理为标准 `SKILL.md` 并引导数学/科学表达主动使用规范行内 LaTeX，明确单视图 20 节点上限不限制总节点数与多层子图下钻。
- **原生 SVG `dsh-plot` 数据图表扩展**：脱离 `jsxgraph` 运行时依赖，改用插件原生 SVG 图表渲染，支持 `function`、`bar`、`line`、`area`、`scatter`、`pie`、`donut` 7 类图表与明暗主题/悬停读数适配。
- **视口适配、语义重心聚焦与详情胶囊优化**：适配按组块宽度计算并同步扣除右侧详情面板宽度；点击节点与关系胶囊采用语义重心聚焦与双层舒适区最小平移拉回；详情关联胶囊升级为紧凑自动层叠与悬停浮层展开（支持点击固定），近距连线胶囊单行省略，管理页支持双击进入与再单击重命名。

正式安装包已通过 Host 和 Client 类型检查（`npm run typecheck`）与本地构建打包（`npm run pack:plugin`）。`dist/releases/xiao-53-dsh-mindmap-0.4.7.tgz` SHA-256 为 `A25D41822FD0E20DB07349249C262EA1333C78E7892750DD77715652A95CE72A`。DSH 真机与离线 HTML 人工验收待执行；本轮未运行自动化测试或浏览器验收。

# 正式版本 v0.4.6

2026-11-24，用户确认 `0.4.5-preview.6` 人工验收通过，同意发布 `v0.4.6`。该版本汇总自 `v0.4.4` 以来 010–014 多轮排版、连线路由与交互深度优化：
- **全局实高联合排版与双列田字协同**：布局阶段按卡片真实测量高度重建行高与闭式曲线代理，引入四阶段确定性全局联合求解，同步优化多分组纵向跨段对齐与田字双列左右内侧贴靠；取消冗余 `columns` 多列模式并紧凑包裹分组外框，既有 `layout.json` 打开零漂移。
- **环路拆解与外侧回边引导**：采用双向边预分离、Tarjan SCC 与加权边界感知 GreedyFAS 保留主干依赖骨架，跨组反馈回边优先对齐视图最外侧边界列避卡。
- **连线分离、外侧拱桥护栏与提层光晕**：实现斜率感知双向斜线滞回配对与平行斜线分离、跨度感知外侧拱桥区间着色分层及顶/左边界标题护栏；仅单击选中节点提层高亮并渲染浅/深色自适应光晕（悬停不跳层），带子图节点改为单击选中高亮、双击进入子图。
- **四维防遮盖关系胶囊与局部整理**：关系胶囊自动避开卡片、已放胶囊、他线与端口/箭头，并针对水平短边自适应收窄 `maxWidth`、竖向短边侧鞍停靠；增量补位优先落回所属分组框内空槽，顶栏新增“整理未锁定节点”（保留 `manual: true` 节点与分组框零位移，支持一步撤销）。
- **详情关系胶囊与 `/mindmap` 提示词**：详情面板新增当前视图前置/后续/补充关系胶囊（点击同层居中并切换详情），同步优化 `/mindmap` 内容组织与关系质量规范。

正式安装包已从锁定依赖重建，通过 Host 和 Client 类型检查与本地构建打包。`xiao-53-dsh-mindmap-0.4.6.tgz` SHA-256 为 `D47956675353A4F494D891636A15C6595A2A8344BDE5BB47C7B3FB2397A326E0`。

[GitHub Release 与安装包](https://github.com/Xiao-53/dsh-mindmap/releases/tag/v0.4.6) · [014 实现清单](../../specs/014-multigroup-layout-routing/tasks.md)

# 开发候选 0.4.5-preview.2

2026-11-23，基于 `0.4.5-preview.1` 优化连线曲线避让与关系胶囊缩放：对超长连线（以及单段绕弧仍未完全避开卡片的连线）采用 De Casteljau 三等分与 $C^1$ 连续单调 Hermite 航点三段避让，并修复曲线避让后连线中央标签未跟随实际曲线中点移动的问题；将点击详情关系胶囊（前置依赖 / 后续节点 / 补充关联）时的相机缩放调整为“当前视图适配缩放 + 10%”（保留搜索与引用回跳的默认缩放不变），离线导出 HTML 同步生效。仅完成 Host/Client 类型检查、构建与打包静态核验；自动化测试与 DSH / 离线人工验收待执行。

[本地安装包](../../dist/previews/xiao-53-dsh-mindmap-0.4.5-preview.2.tgz) · [010 实施交付记录](../../specs/010-layout-authoring-navigation/implementation-status.md)

# 开发候选 0.4.5-preview.1

2026-11-23，完成 010 四向邻接排版与贝塞尔避让、`/mindmap` 生成质量提示词、详情关系胶囊及选中状态解耦实现，并重整打包输出目录逻辑（统一包名 `@xiao-53/dsh-mindmap`，预发布产物归入 `dist/previews/`、正式发布产物归入 `dist/releases/`）。仅完成 Host/Client 类型检查、构建与打包静态核验；自动化测试与 DSH 真机人工验收待执行。

[本地安装包](../../dist/previews/xiao-53-dsh-mindmap-0.4.5-preview.1.tgz) · [010 实施交付记录](../../specs/010-layout-authoring-navigation/implementation-status.md)

# 正式版本 v0.4.4

2026-11-20，用户确认 `0.4.4-preview.1` 人工验收通过，同意发布 `v0.4.4`。该版本新增暗色模式（自动同步 DSH 宿主主题 `body[data-ds-dark-theme]`、离线 HTML 自动适配 `prefers-color-scheme: dark`，并在目录页与阅读页提供快捷明暗切换，覆盖画布节点、连线端口、Markdown 编辑器、KaTeX 公式及 JSXGraph 图表），并包含架构健壮性加固改动。

正式安装包已从锁定依赖重建，通过 Host 和 Client 类型检查与本地构建打包。`dsh-mindmap-0.4.4.tgz` SHA-256 为 `A0F7A2C4C9A938CDC5547DF0F3822AB83BEAF63E4A4F6A94DD5923E063692094`，`xiao-53-dsh-mindmap-0.4.4.tgz` SHA-256 为 `0164D624AA5770FDF61A9257541429EDEC0076E666B77D8459A50BF2EF999B4A`。

[GitHub Release 与安装包](https://github.com/Xiao-53/dsh-mindmap/releases/tag/v0.4.4)

# 正式版本 v0.4.3

2026-11-19，用户确认 `0.4.3-preview.2` 在 DSH Desktop `0.2.2-rc.5` 上启动及打开正常，同意发布 `v0.4.3`。该版本将 `engines.dsh` 与 DSH 宿主接口 `peerDependencies` 范围调整为 `>=0.2.2-alpha.3 <0.3.0-0`，并将 `@deepseek-ai/*` 宿主/客户端共享包从 `dependencies` 移至 `peerDependencies` 与 `devDependencies`（`@deepseek-ai/dsh-util-workspace-path` 随客户端打包，移至 `devDependencies`），避免将旧版 `dsh-tools` / `dsh-skill` 写入用户 profile 的 `node_modules` 导致 DSH 升级后启动冲突。

正式安装包已从锁定依赖重建，通过 Host 和 Client 类型检查与本地构建打包。`dsh-mindmap-0.4.3.tgz` SHA-256 为 `D461C5E3FB7CE28634E62A606C2FE1BFD8CC58FF8F08A45D130FA74E46ED4B76`，`xiao-53-dsh-mindmap-0.4.3.tgz` SHA-256 为 `3AD14AF20474A54D06B138D649503318930725630B160880EFCEDAB3E50A532C`。

[GitHub Release 与安装包](https://github.com/Xiao-53/dsh-mindmap/releases/tag/v0.4.3)

# 开发候选 0.4.3-preview.2

将 5 个 `@deepseek-ai/*` 包移出 `dependencies`（宿主/客户端共享包转入 `peerDependencies` + `devDependencies`，`dsh-util-workspace-path` 仅保留在 `devDependencies`），清除 profile `node_modules/@deepseek-ai` 中的旧版本覆盖问题；类型检查、构建、打包及 DSH Desktop `0.2.2-rc.5` 打开验证通过。

[本地安装包](../../dsh-mindmap-0.4.3-preview.2.tgz)

# 开发候选 0.4.3-preview.1

将 `engines.dsh` 与相关依赖版本范围由精确 `0.2.2-rc.3` 放宽为 `>=0.2.2-alpha.3 <0.3.0-0`。类型检查、构建与打包通过。

[本地安装包](../../dsh-mindmap-0.4.3-preview.1.tgz)

# 正式版本 v0.4.2

2026-11-18，用户确认最新 `0.4.2-preview.2` 人工验收通过，同意发布 `v0.4.2`。该版本优化了导图管理页面：支持将导图直接拖动到指定导图下方或上方落位并手动排序、支持单层文件夹手动排序且禁止文件夹嵌套、修复展开文件夹内拖动冒泡回根目录的问题，以及支持排序结果跨刷新/增删/还原持久保留。

正式安装包已从锁定依赖重建，通过 Host 和 Client 类型检查与本地构建打包。安装包 SHA-256 为 `38a2fd93999b33a0fde12238106f8df820c940531258595dd8d76a37bf9f86f6`。

[GitHub Release 与安装包](https://github.com/Xiao-53/dsh-mindmap/releases/tag/v0.4.2) · [实现清单](../../specs/008-library-drag-sort/tasks.md) · [验收指南](../../specs/008-library-drag-sort/quickstart.md)

# 开发候选 0.4.2-preview.2

移除拖放落位后的“已调整导图位置”及“已调整文件夹顺序”顶部提示文案，避免拖动后列表位置下移；保留保存失败错误提示。类型检查、构建与打包通过，用户 DSH 真机复验确认通过。

[本地安装包](../../dsh-mindmap-0.4.2-preview.2.tgz)

# 开发候选 0.4.2-preview.1

008 思维导图管理页拖放定位与手动排序：扩展 `library.json`（保持 `schemaVersion: 1`）可选字段 `rootMapOrder` 与 `folderMapOrders`；强制单层文件夹并支持文件夹与导图各自手动排序；新增横向插入指示线并阻断文件夹内子列表冒泡；搜索筛选与回收站视图下禁用拖放。类型检查、构建与打包通过。

[本地安装包](../../dsh-mindmap-0.4.2-preview.1.tgz) · [规范](../../specs/008-library-drag-sort/spec.md)

# 正式版本 v0.4.1

2026-11-18，用户确认最新 `0.4.1-preview.11` 测试通过，同意发布。该版本为 DSH `v0.2.2-rc.3` 的原生侧栏插件，包含节点正文实时预览、图片拖动与整张删除修复，以及更新的 `/mindmap` Skill。详细验收场景及专项覆盖见现有记录。

正式安装包已从锁定依赖重建，通过 Host 和 Client 类型检查。宿主输出及客户端运行代码与通过验收的候选一致，客户端构建目录标签随构建位置变化。安装包 SHA-256 为 `c25f137809eaf31043f18ba5884cf3b14c9d300220f03b7f4479b893ddef724b`。

[GitHub Release 与安装包](https://github.com/Xiao-53/dsh-mindmap/releases/tag/v0.4.1) · [定向验收提示词](../archive/validation/dsh-regression-prompt.md#v041-定向验收提示词)

# 开发候选 0.4.1-preview.11

在图片左侧按 Delete 或右侧按 Backspace 会删除完整图片引用，可撤销。兼容误删 `!` 的插件图片链接，预览中仍可显示，移动后保存为标准 Markdown 图片。图片预览切开编辑视口时，后续标题和列表继续应用排版。

[本地安装包](../../dsh-mindmap-0.4.1-preview.11.tgz) · [图片删除与排版复验](../../specs/007-markdown-live-preview/quickstart.md#4-图片图表与精确原文sc-004)

基于 `0.4.1-preview.10` 打包。类型检查、构建和包内容核对通过。DSH 真机键盘删除与排版待复验。

# 开发候选 0.4.1-preview.10

更新内嵌 `/mindmap` Skill。新增详情原位编辑、图片和整图移动、右键定位的操作说明，明确每个视图默认 20 节点的提交前复核，以及图表修改所需的引用复核和实际反馈。

[本地安装包](../../dsh-mindmap-0.4.1-preview.10.tgz) · [定向验收提示词](../archive/validation/dsh-regression-prompt.md#v041-定向验收提示词)

基于 `0.4.1-preview.9` 打包。类型检查、构建及包内 Skill 注册和正文核对通过。DSH 实际加载、生成效果和交互验收待完成。

# 开发候选 0.4.1-preview.9

节点详情编辑时可直接拖动图片，沿用图表的段落间落点提示。松手后移动原图片引用并进入自动保存和正文撤销。图片使用正文内指针拖动，放到 DSH 提问框或其他正文外位置时取消移动。

[本地安装包](../../dsh-mindmap-0.4.1-preview.9.tgz) · [图片拖动复验](../../specs/007-markdown-live-preview/quickstart.md#4-图片图表与精确原文sc-004)

基于 `0.4.1-preview.8` 打包。类型检查、构建和包内容核对通过。DSH 真机拖动、提问框和保存后重开待人工复验。

# 开发候选 0.4.1-preview.8

行内公式改为按正文基线对齐，隐藏自身滚动条，超宽时仍可横向滚动。普通公式和列表内公式共用该样式。

[本地安装包](../../dsh-mindmap-0.4.1-preview.8.tgz) · [公式复验](../../specs/007-markdown-live-preview/quickstart.md#3-行内和独立公式sc-003)

基于 `0.4.1-preview.7` 打包。类型检查、构建和包内样式核对通过。DSH 实机公式排版待复验。

# 开发候选 0.4.1-preview.7

修复实时预览切回排版时的额外断行。笔记图片样式仅作用于带图片来源的元素，CodeMirror 的光标占位沿用上游行内布局。

[本地安装包](../../dsh-mindmap-0.4.1-preview.7.tgz) · [行内排版复验](../../specs/007-markdown-live-preview/quickstart.md#2-排版选区与输入sc-001sc-002)

基于 `0.4.1-preview.6` 打包。类型检查、构建及包内样式核对通过。DSH 窄栏和常规宽度的人工排版复验待完成。

# 开发候选 0.4.1-preview.6

007 节点正文实时预览。侧栏在线编辑使用 CodeMirror 6 的 Markdown 文档与选区。公式和文字格式可在正文原位编辑，列表回车和退格走编辑器键位。自动保存、图片、整图拖放与删除、DSH 引用及离线只读继续走各自现有入口。

[本地安装包](../../dsh-mindmap-0.4.1-preview.6.tgz) · [实现清单](../../specs/007-markdown-live-preview/tasks.md) · [真机与离线验收](../../specs/007-markdown-live-preview/quickstart.md)

- 候选从正式版基线 `39e803d` 加 007 源码和锁定依赖组装，包名 `dsh-mindmap`，目标 DSH `0.2.2-rc.3`。SHA-256 为 `1224ecaf53b33653f4323a8179c8d2ce09ebfd19c943ed37ba1469ea64b954d4`。
- 已通过 TypeScript 类型检查、本地构建、打包及包内容检查。esbuild 依赖图确认 CodeMirror 仅进入在线客户端，离线构建保留 KaTeX 和 JSXGraph。
- DSH 真机键盘、中文输入、图表操作、引用回跳、自动保存及断网 HTML 人工验收待完成。自动测试、浏览器检查与保存故障注入未执行。

# 正式版本 v0.4.0

2026-11-18，用户确认最新 `0.4.0-preview.11` 人工测试通过，同意发布 `v0.4.0`。范围包括节点读写、图片和公式、图表与正文位置引用、保存和布局、独立 HTML。单项量化指标及内部故障专项沿用各自的记录。

[GitHub Release 与安装包](https://github.com/Xiao-53/dsh-mindmap/releases/tag/v0.4.0) · [累计回归提示词](../archive/validation/dsh-regression-prompt.md)

# 开发候选 0.4.0-preview.11

编辑正文时，可以在段间空白、正文开头和末尾右键选择「添加此位置到正文」，将位置引用加入 DSH 提问框。手动发送图表或公式请求后，插件核对相邻内容并在空白落点插入。文字处取点时，图表和独立公式沿用段后放置。

重新导出的 HTML 在顶部提供排版切换。切换只调整当前视图，结果留在页面内存。类型检查和本地打包通过，待 DSH 与离线人工复验。

[安装包](../../dsh-mindmap-0.4.0-preview.11.tgz) · [累计回归提示词](../archive/validation/dsh-regression-prompt.md)

# 开发候选 0.4.0-preview.10

重新导出的独立 HTML 可自由拖动画布节点，连线跟随，分组背景保持。移动在当前页面内存保留，刷新恢复导出位置。标题、摘要和笔记继续只读。类型检查和本地打包已通过，离线人工验收待复验。

DSH 人工反馈确认空白行取点未通过，后续规则见 [正文选点设计](../../specs/005-unify-note-presentation/insertion-followup.md)。用户确认沿用图表段后插入。

[安装包](../../dsh-mindmap-0.4.0-preview.10.tgz) · [累计回归提示词](../archive/validation/dsh-regression-prompt.md)

# 开发候选 0.4.0-preview.9

修正编辑态的「添加图表/公式」菜单。菜单在笔记面板内靠近选点显示，获取焦点时不滚动正文。正文限制为纵向滚动，引用回跳只在笔记内垂直定位。恢复编辑态选文的「添加到正文」，选中文本后可用浮条，右键点在选区内也可使用。引用插入保留 DSH 草稿已有选区内容。

[安装包](../../dsh-mindmap-0.4.0-preview.9.tgz) · [累计回归提示词](../archive/validation/dsh-regression-prompt.md)。类型检查和本地打包已通过，DSH 实机验收待执行。

# 开发候选 0.4.0-preview.8

节点详情的阅读与编辑使用同一渲染和排版。编辑时可拖动、删除并撤销整张图，正文右键可将插入位置加入 DSH 草稿。节点在画布中移动时沿用已有分组背景。Host 和 Client 类型检查通过，已构建本地安装包。DSH 实机与离线 HTML 验收待执行。

[安装包](../../dsh-mindmap-0.4.0-preview.8.tgz) · [功能验收](../../specs/005-unify-note-presentation/quickstart.md) · [0.3.12 起累计回归提示词](../archive/validation/dsh-regression-prompt.md)

# 开发候选 0.4.0-preview.7

/mindmap 的节点组织提示已更新并本地打包。默认每页最多 20 个显示节点，生成效果待人工验收。详细提示见 [导图提示词](../mindmap-authoring-prompts.md)。

# 开发候选 0.4.0-preview.6

节点笔记函数图、统计图、DSH 草稿引用和离线只读单文件已构建打包。人工验收待执行，见 [图块交付](../archive/validation/function-plot.md)。

# 开发候选 0.4.0-preview.5

节点笔记公式阅读、可视编辑与离线导出已构建打包。实机验收待执行，见 [当前交付](../archive/validation/latex-formula-preview.md)。以下为历史记录。

# 开发候选 0.4.0-preview.2

原位编辑、单键循环排版及自动保存已构建打包。保存专项 17 项通过，DSH 人工验收待执行。见 [当前交接](../archive/validation/edit-layout-history.md)。以下为历史记录。

# 开发预览：0.4.0-preview.1（尚不开放手动保存）

2026-11-18 已按用户授权同步 tasks 并继续 implement。详情/图片、分组排版/重置、30 步历史及保存协调代码已生成预览包；新写入仍关闭，实际磁盘自动保存尚未交付。32/42 项代码/契约工作完成，内部证据、人工验收及完整可保存候选等 10 项保持未完成，见 [交接记录](../archive/validation/edit-layout-history.md) 与 [任务](../../specs/002-edit-layout-history/tasks.md)。仅静态核对、构建打包；没有运行自动测试、类型检查、浏览器、故障注入或人工验收。

0.3.12 仍为已验收稳定版，下方记录不因新预览改变。旧 T047～T051 仅在本增量范围内获得实现覆盖，完整结构编辑及旧专项不一并完成。

# 当前交付：0.3.12，回收站分类切换修正

“回收站”与“未完成创建”均可点击，分别选择各自列表，点击当前分类保持原位，选中颜色统一。已构建`dsh-mindmap-0.3.12.tgz`；2026-11-15用户明确反馈“dsh验收通过了”，当前版本按整体反馈记录DSH人工验收通过，T145完成，见[人工记录](../archive/validation/0.3.12.md)。Agent未运行自动测试、类型检查、浏览器或视觉验收。内部故障、取消、竞争与中断边界及旧专项保持原验证状态。

# 历史交付：0.3.11，创建失败占位处理

atlas_create完整候选校验前置，避免invalid_data先留下目录；占位后失败受控释放并保留请求指纹。回收站“回收站”文字右侧新增“未完成创建”二级入口，可按项清理；DSH新增atlas_cleanup_create工具，两者共用状态检查与清理服务，拒绝完整地图、未知内容和活动事务。显式清理保留作废标记防止旧请求复活；历史占位不自动删除。官方文件接口不支持目录删除，必要标记及空目录保留。已构建打包`dsh-mindmap-0.3.11.tgz`，未运行自动测试、类型检查、故障注入或浏览器/视觉验收，详见[0.3.11交付](../archive/validation/0.3.11.md)。本版实际行为及内部失败边界待验证。

# 历史交付：0.3.10，skill新建契约与完整示例

按用户反馈优化skill的自足性：区分新建与已有图定位，明确新建无需先列图查重；补齐中心节点、画布出现位置、关系展示及正文映射语义，内嵌完整创建参数示例。格式说明不依赖用户历史地图，用户指定参考或复用时仍可读取相关内容。已构建打包`dsh-mindmap-0.3.10.tgz`，未运行自动测试、类型检查、浏览器或视觉验收；实际效果待[0.3.10人工验收](../archive/validation/0.3.10.md)。0.3.9既有人工通过记录保留，不代替本次验证。

# 历史交付：0.3.9，原生mindmap skill

2026-11-15按用户选择改为DSH原生`/mindmap` skill，选择后随需求手动发送，由宿主加载；旧`/minimap`命令、recover子命令和兼容提示全部删除。skill补齐地图定位、按需分页读取、节点/分组/子图组织、局部修改及删除范围规则。人工编辑器、撤销、显式重排与可选导出扩展继续暂缓。

已构建打包`dsh-mindmap-0.3.9.tgz`；2026-11-15用户明确反馈“人工验收通过了”，本版已实现范围人工验收通过，T139完成，见[0.3.9交付](../archive/validation/0.3.9.md)。开发交付仅静态核对与构建，未运行自动测试、类型检查、浏览器或视觉验收；本次只更新人工验收记录。旧恢复命令随用户要求删除，事务保护与恢复资料保留，但本版没有新的用户恢复入口。未实现范围及量化专项不因本次反馈自动完成，下方历史“当前交付”不代表最新入口。

# 历史交付：0.3.8同版本，节点跟手、端点180ms换位

2026-11-15 用户进一步确认所列六组功能“全都通过”：管理页与回收站、鼠标侧键、阅读细节、完成后自动打开、保存状态与未保存保护、DSH工具完整流程。当前已实现范围人工验收全部通过，T103/T107/T111/T114/T117/T122/T125/T128/T137已完成，详见[验收汇总](../archive/validation/0.3.8.md)。下方各历史版本的“待验收”由此结果覆盖；已撤回动画方案不再验收，未来未实现范围与量化性能/深度/试用专项不因本次反馈自动完成。

2026-11-15 用户反馈“不错，验收通过”，本次节点跟手、端点180ms动画与连线同步人工通过，T137完成。其他历史专项不自动视为通过，CPU改善未测量。

按用户澄清移除节点拖动补间，将动画改为端点沿卡片边缘换位180ms，连线和箭头共享端点帧；减弱动画设置不跳过端点位置反馈。保持0.3.8，覆盖构建安装包，未运行自动测试或浏览器验收，见[最新说明](../archive/validation/0.3.8.md)。

# 历史交付：0.3.8同版本，统一300ms动画

所有节点位移统一300ms，取消拖动/松手两套动画与提起偏移；拖动过程中端点实时重排，连线同步。已覆盖重建0.3.8安装包，未运行自动或浏览器验收，见[最新说明](../archive/validation/0.3.8.md)。

# 当前交付：0.3.8同版本动画重做，待人工复验

按用户最新选择取消性能采样及后续性能重构，不递增版本；动画改为持续帧循环、短跟随、5px提起及最多180ms落位，节点与端点/连线同步。覆盖重建0.3.8安装包，未运行浏览器或自动验收，未测量CPU。详见[最新说明](../archive/validation/0.3.8.md)。

# 当前交付：0.3.8，拖动开销与跟随动画

将拖动预览留在画布内并合并鼠标事件，复用端点排序及未变卡片/连线；补上70ms拖动跟随和松手收尾，transform位移共享坐标。已构建打包，CPU/帧率和交互尚待真机复验，未运行自动测试或浏览器验收，见[0.3.8交付](../archive/validation/0.3.8.md)。

# 当前交付：0.3.7，保存状态图标

布局保存相关横幅改为右上角小图标，区分已保存/保存中/未保存/失败，点击后查看详情并重试或放弃。已构建打包，未运行自动测试或浏览器验收，见[0.3.7交付](../archive/validation/0.3.7.md)。

# 当前交付：0.3.6，统一四边排序与轻量位移

按用户最新选择撤销开发中的曲线交叉搜索，四边共用对端投影排序并允许复杂图保留交叉；加入140ms节点位置过渡，卡片/端点/连线同步，拖动跟手。已构建打包，未运行自动测试、浏览器或视觉验收，见[0.3.6交付](../archive/validation/0.3.6.md)。

# 当前交付：0.3.5，端点与通用模板调整

端点按对端实际位置迭代排序、区分子图和详情标识；修正选文按钮、3秒提示淡出及通用文案；当前会话地图工具保存成功后自动打开目标导图，关系标签仅必要时写。已构建打包，人工验收待执行，见[0.3.5交付](../archive/validation/0.3.5.md)。未运行自动测试或浏览器检查。

# 当前交付：0.3.4，鼠标侧键页面导航修正

主管理页、回收站与导图统一记录页面切换；知识笔记打开/切换/关闭及同视图定位不占侧键历史。已构建打包dsh-mindmap-0.3.4.tgz，人工复验见[0.3.4交付](../archive/validation/0.3.4.md)。未运行自动测试、类型检查、浏览器或视觉验收。以下为历史记录。

# 当前交付：0.3.3，管理页视觉反馈修正

回收站入口移至右上角低调图标；勾选框明确白底；文件夹展开符统一SVG；移除删除/永久删除后的常驻成功消息。搜索保留。已构建打包，未进行测试或视觉验收，人工复验见[0.3.3交付](../archive/validation/0.3.3.md)。以下为历史记录。

# 当前交付：0.3.2，恢复搜索并修正目录加载

恢复管理页搜索区，统一单层边框。目录只读取结构摘要，合并重复请求、减少监听ready复核，返回目录保留现有列表并后台更新。构建打包完成，未执行自动测试、浏览器或真机耗时测量。详情见[0.3.2交付](../archive/validation/0.3.2.md)，以下为历史记录。

# 当前交付：0.3.1，管理页与回收站待人工验收

管理页精简为统一列表、紧凑菜单和行内重命名；选择模式按需显示批量控件。删除无二次确认，回收站支持单项/批量/全部还原、永久删除所选及清空；详情及边界见[0.3.1交付](../archive/validation/0.3.1.md)。本轮仅构建打包，未运行自动测试、类型检查、浏览器或视觉验收。

# 当前交付：0.3.0，待人工验收

已实现下阶段布局保护、atlas_list/read/create/preview/apply五工具、内嵌mindmap skill及`/minimap`命令，支持架构、流程、知识等通用思维导图。内部保存/恢复专项10项通过，构建打包完成；未运行完整回归、类型检查、界面自动测试、DSH真机、浏览器或视觉验收。详见[0.3.0交付与人工场景](../archive/validation/0.3.0.md)。

以下为历史交付及排期记录，以本节和0.3.0说明为准。

# 最新后续安排

用户确认：现有全图离线HTML已够用，按当前需求完成；旧分享扩展不再作为当前功能缺口。后续分为“下阶段完成”与“将来完成”，见[后续工作安排](../archive/validation/remaining-work.md)。下阶段补已有布局保护、DSH工具、内嵌skill及其配套写入保护；人工编辑/撤销、显式重排与可选分享扩展留到将来。本轮只更新范围和排期，未实现、构建、打包或运行测试。

# 0.2.5 用户人工验证通过

用户已明确反馈“人工验证通过”，当前候选及本轮修正按该反馈记录通过，T098已更新。旧记录中的“待验”保留为当时历史状态；没有把未实现功能、内部崩溃恢复和旧专项量化指标一起视为完成。最新剩余功能见[剩余工作核对](../archive/validation/remaining-work.md)。本轮仅静态检查与文档更新，未运行测试、类型检查、构建、浏览器或视觉验收。后续不再提供DSH更新提示词。

# 当前交付：0.2.5

按用户反馈统一两类箭头尺寸（显式SVG三角形替代随线宽缩放的marker），曲线在底边外侧结束，通过短柄连接箭头，避免曲线侧漏。已构建打包dsh-mindmap-0.2.5.tgz，T098待人工复验；未运行测试、类型检查、浏览器或视觉验收。以下保留历史记录。

# 当前交付：0.2.4

修正用户反馈的下方箭头与进入点圆心偏移：端点移至画布SVG坐标，统一半径与描边，marker尖端锚点对齐；插件和离线共用。构建打包dsh-mindmap-0.2.4.tgz，T096待人工复验；未运行测试、类型检查、浏览器或视觉验收。以下为历史候选记录。

# 当前交付：0.2.3

按用户截图移除阅读标题栏内部小叉号、独立上一级及本节笔记按钮，修正刷新图标路径及尺寸。已构建打包dsh-mindmap-0.2.3.tgz，T094待人工复验；未运行测试、类型检查、浏览器或视觉验收。以下保留先前候选历史状态。

# 当前交付：0.2.2

0.2.1人工验收收到“部分通过”及8项具体问题；未提供逐场景通过结果，原人工任务保持待验。0.2.2已完成修正并构建打包，结果待用户复验，见[反馈与修正](../archive/validation/feedback-0.2.1.md)。本轮未运行自动测试、类型检查、浏览器或视觉验收，未修改DSH profile、提交或推送。

本次调整优先于下方历史描述：去掉空白新建导图及提问入口；节点右键仅添加到正文，选文浮条自动显示；详情可调宽；目录支持改名/拖放/文件夹管理与可恢复回收站；侧键可退回目录并前进恢复；端点统一SVG圆形。创建工具/内嵌skill未实现。

以下保留先前候选与历史证据，不能作为0.2.2验收通过依据。

# 候选版本交付状态

当前候选版本0.2.1（继承0.2.0范围，增加侧键导航），目标DSH v0.2.2-rc.3；包括首期及用户指定的收纳、v17整体移植增量。可人工验收场景统一交用户执行，见 [当前候选人工验收](../archive/validation/current-candidate.md)；最终候选尚未通过真机或离线浏览器验收。未自行提交、推送、发布或修改用户DSH profile。

FR-031/T084已核对并补齐：历史返回/前进、相机与笔记滚动恢复、新分支、失效出现位置清理、会话及面板边界、动画期间重复侧键保护、问题草稿保护。已执行 npm run pack:plugin，生成 dsh-mindmap-0.2.1.tgz（5个文件）；未运行测试、类型检查、浏览器或视觉验收。T085仍未完成，由用户提供真机及离线人工结果后更新。安装更新提示词见 [DSH更新提示词](../archive/prompts/dsh-update-prompt.md)。

## 历史证据

0.1.0 历史本地验证：`npm test` 41/41 通过；`npm run typecheck` 的 Host / Client 均通过；一次基准运行的20次纯逻辑搜索/路径计算最大为2.86ms，布局节点重叠为0。这些检查未覆盖浏览器插件注册外壳，不能证明真实客户端加载成功。

0.1.0 用户真机反馈：客户端报 `loaded without registering "dsh-mindmap" via __ModuleLoader__load`，原生入口没有出现，加载失败。0.1.1 将浏览器产物改为官方闭包工厂注册格式，仅将宿主平台模块作为外部依赖，其余依赖打包；Host 与 Typert 仍为 ESM。遵循用户要求，本次只重新构建和打包，不运行自动验证脚本；真实加载由用户确认，暂不标通过。

| 需求 | 实现/验证状态 |
| --- | --- |
| FR-001～006 | 原生侧栏、固定模板、导航、关系、笔记、面板适配与键盘已实现；真实挂载与视觉待验 |
| FR-007、012 | 跨层搜索、完整可读复制及失败反馈已实现；真实耗时待验 |
| FR-008～011 | 详情选文、会话绑定插入、自包含引用及降级回跳已实现；真实草稿/附件/发送待验 |
| FR-013～015 | JSON/Markdown 读取、布局补位、完整候选刷新和最后有效快照已实现；真实事件时延待验 |
| FR-016 | 选择页已能创建合法空白图；内容/关系/视图编辑仍未完成 |
| FR-017～018 | 拖动、实时连线、条件布局保存和失败保留内存位置已接入，待人工验收；显式重排、撤销及完整编辑关闭/切换保护仍未完成 |
| FR-019～021 | 单HTML全图下载与离线阅读器已接入，待人工验收；currentView范围、预检/省略、未保存标记、默认exports及重复导出保护仍未完成 |
| FR-022 | 非执行内容和授权/路径边界有自动化证据；实际宿主权限配置待验 |
| FR-023～024 | 原生CRUD工具及多文件失败恢复仍未实现，不向DSH注入未注册工具 |
| FR-025 | 选择页单文件空白建图、独立身份及目录已接入，待人工验收；工具创建和中断恢复仍未完成 |
| FR-026 | map.json/Markdown/layout.json职责及独立library.json已接入；默认exports保存与多文件内容写入仍未完成 |
| FR-027 | 初始及新增布局补位、既有位置保护和拖动保存已接入，当前候选待人工验收；显式重排/撤销仍未完成 |
| FR-028 | 无固定业务深度，20 层路径自动测试通过；20 层创建保存重开属于后续范围 |
| FR-029 | 节点引用和节点/选文问题草稿文本已接入，待人工验收；问题草稿的稳定来源引用及统一默认问题仍待补齐 |
| FR-031 | 0.2.1已补齐侧键导航并构建打包；T085人工验收未执行 |
| FR-030 | 复用原型颜色、字体/尺寸、图标与过渡机制；实际逐项视觉验收待执行 |

| 指标 | 当前证据 |
| --- | --- |
| SC-001、011 | 历史状态/DOM检查不代表最终0.2.0通过；六种尺寸、视觉及可见动画时长交人工验收，未执行 |
| SC-002、008 | 5 人试用未执行 |
| SC-003 | 快照、拒绝、降级和 DOM 选区已测；20 例真实宿主未执行 |
| SC-004 | 100 节点/10 视图/5000 字笔记纯逻辑基准已测；GUI 打开及各20次端到端测时未执行 |
| SC-005 | 10 有效/10 无效候选替换已测；GUI 事件传播与两秒时限未执行 |
| SC-006、009 | 完整编辑及工具能力未完成，保留后续验收；既有局部证据不代替完整失败恢复验证 |
| SC-007 | 当前全图离线HTML下载交人工验收，未执行；仅当前视图及其他完整分享要求未完成，不能标整体通过 |
| SC-010 | 空白建图与两工作区同名图的下载内容隔离子集交人工验收，未执行；完整创建/改名重开/默认exports隔离/重复导出保护/中断恢复仍待相应能力完成后验收 |
| SC-012 | 首期20层路径、无重叠补位、既有manual坐标保持已测；完整保存重开未纳入 |

剩余首期人工验收为T023、T029、T037、T040、T068，当前增量交接为T083，节点完整行为见T030～032；完整分享和跨工作区工具验收仍保留T057/T066。它们保持未完成，当前人工场景全部为未执行；代码、构建和历史测试不能代替用户实际结果。

限制：单文件读取上限64 MiB，目录截断明确失败；本地资源支持 png/jpg/jpeg/gif/webp/pdf/txt，SVG与其他资源类型明确拒绝（界面内置SVG不属于内容资源）；原始HTML显示为文字；数学采用原始可读字符，不提供完整TeX排版。文件观察失效时需手动刷新。当前不处理多文件事务，发现活动/待恢复操作时拒绝正常读取；全图导出使用浏览器下载，不保证默认本图exports位置或自动防覆盖。

## 当前候选 0.2.0：v17 整体移植，待手动验收

用户反馈 0.1.3 的节点拖动缺失、绘图与图标不符合原型，要求整体重构。0.2.0 已移植 v17 样式、14 个节点 SVG、工具栏 SVG、独立端口与曲线算法，补齐节点拖动、滚轮缩放、节点加入正文、问题草稿与独立离线 HTML。来源会话写策略已传入所有写入，保留只读限制与版本冲突拒绝。

用户要求停止自主检查前，已完成原型各视图端口与曲线逐条比对、14 个 SVG 元素比对、局部拖动／引用／草稿测试及文件策略用例，也在浏览器用原型数据观察了根视图、LS 子图和第三级视图。最后一次完整测试早于后续改动，曾有一项测试因按钮文字变更失败，随后局部修正已通过；最终 0.2.0 未重新运行全套测试，未在 DSH 中完成真实验收。用户最新要求之后仅执行构建打包，不再运行测试或浏览器检查。

截图所示 atlas-check-881ayz 根视图只有 2 条关系／7 个节点；4 个节点未连接来自样本内容不足，未擅自修改用户文件或按位置伪造关系。新版内容提示词已要求逐节点核对关系覆盖与方向。
