# 运行时提示词与渐进式 Skill 目录

## 单一真相源（`src/server/prompts/mindmap/`）

插件运行时 Skill 已收口为标准渐进式目录 [`src/server/prompts/mindmap/`](../src/server/prompts/mindmap/)，作为 DSH 插件与外部 Stdio MCP 的唯一源文件：

- [`SKILL.md`](../src/server/prompts/mindmap/SKILL.md)：极简任务路由入口（含 YAML frontmatter：`name`、`description`、`whenToUse`），不再一次性塞入全部细则。
- [`references/create.md`](../src/server/prompts/mindmap/references/create.md)：新建导图、黑盒父节点与白盒原子子图拆分、轻量 Markdown DSL 语法及两步提交流程。
- [`references/edit.md`](../src/server/prompts/mindmap/references/edit.md)：读取与局部修改、侧栏位置/图表引用定点操作、删除预览保护与异常处置。
- [`references/plots.md`](../src/server/prompts/mindmap/references/plots.md)：原生 SVG `dsh-plot` 图表格式与触发规则。

## 按需加载机制（`atlas_guide` + 短路由）

- **DSH 插件运行时**：`scripts/build.mjs` 在构建期将上述 4 份 Markdown 打包内联进 `lib/index.js`；`src/server/prompts/register.ts` 通过 `ctx.skills.register` 注册短路由 `SKILL.md` 为 `/mindmap`，模型按任务调用只读工具 `atlas_guide({ topics: ["create" | "edit" | "plots"] })` 按需拉取对应手册，规避宿主沙箱无法跨工作区读插件松散文件的问题。
- **外部 Stdio MCP**：`scripts/mcp-server.mjs` 在开发/源码态实时直读 `src/server/prompts/mindmap/` 目录；`initialize.instructions` 仅下发极短路由提示（可通过 `--no-instructions` 或 `ATLAS_NO_INSTRUCTIONS=1` 完全静音，避免与用户自建外部 Skill 冲突），详细手册同样经 `atlas_guide` 按需读取。
- **策略常量同源**：类别枚举、图标枚举、ID 正则与质量传感阈值集中定义在 [`src/shared/authoring-policy.ts`](../src/shared/authoring-policy.ts)，由解析、校验与 `src/shared/map-quality.ts` 共用。

## 维护约定

1. 所有创作规则与手册只在 `src/server/prompts/mindmap/` 中维护，本文件不再复制具体 DSL 模板或旧版 v0.3 JSON 变更参数示例。
2. 调整 `src/server/prompts/mindmap/` 后，外部 MCP 重启即生效；DSH 插件需重新构建打包并更新安装。
3. 仓库 `.agents/skills/` 为开发期 Spec Kit / 工程协作技能，与运行时 `/mindmap` 技能独立。
