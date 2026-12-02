# dsh-mindmap 文档索引

本目录按“**现行活跃文档**”与“**历史归档（`archive/`）**”分层整理，方便快速定位当前生效的规范、工程文档与研究交接资料。

---

## 一、现行活跃文档

| 路径 | 说明 |
| --- | --- |
| [mindmap-storage-format.md](mindmap-storage-format.md) | 现行数据契约（`map.json`、`layout.json`、Markdown 笔记、图块与 `library.json`） |
| [mindmap-authoring-prompts.md](mindmap-authoring-prompts.md) | 运行时 `/mindmap` 渐进式 Skill 目录与 `atlas_guide` 按需手册说明（源文件位于 `src/server/prompts/mindmap/`） |
| [architecture-remediation-handoff.md](architecture-remediation-handoff.md) | 架构全面审核后的分专题整改交接文档（`#2`–`#9` 深化清单、高危 Bug 定位与新会话启动提示词） |
| [adr/0001-bundled-progressive-skill-via-guide-tool.md](adr/0001-bundled-progressive-skill-via-guide-tool.md) | 架构决策记录（ADR）：通过 `atlas_guide` 按需分发内联渐进式 Skill 手册 |
| [plugin-development.md](plugin-development.md) | 插件工程构建、打包（`npm run pack:plugin`）与 DSH 加载说明 |
| [dsh-development.md](dsh-development.md) | DSH 官方文档、仓库链接与本地工具入口索引 |
| [validation/release-status.md](validation/release-status.md) | 持续维护的版本发布与构建状态主记录（当前最新：`v0.4.7`） |
| [skill-research-handoff/](skill-research-handoff/01-research-brief-and-diagnosis.md) | 面向 Google Deep Research 的新版 Skill 与约束研究交接资料包（共 4 份文档） |
| [images/interface-preview.png](images/interface-preview.png) | 项目 `README.md` 界面预览封面图 |
| [knowledge_atlas_demo_v17.html](knowledge_atlas_demo_v17.html) | 早期 HTML v17 视觉原型（因单元测试 `tests/support/prototype.ts` 与宪章直接引用该路径，保留原位不动） |

---

## 二、历史归档（`archive/`）

已完结的阶段性调研、早期手工验证提示词、旧版本宣传/研究交接及历史版本验收记录均已统一归入 `docs/archive/`（保留完整 Git 历史）：

- **`archive/early-research/`**：项目启动期选型调研
  - [archify-reference.md](archive/early-research/archify-reference.md)（Archify 参考调研）
  - [sidebar-integration-research.md](archive/early-research/sidebar-integration-research.md)（DSH 侧栏与输入框联动调研）
- **`archive/handoffs/`**：已完结的历史研究与宣传交接
  - [layout-routing-research-handoff.md](archive/handoffs/layout-routing-research-handoff.md)（`0.4.5-preview.5` 阶段排版/连线研究交接，已由 014 与 `v0.4.6` 落地）
  - [v0.4.0-writing-handoff.md](archive/handoffs/v0.4.0-writing-handoff.md)（`v0.4.0` 更新文案交接）
  - [v0.4.6-writing-handoff.md](archive/handoffs/v0.4.6-writing-handoff.md)（`v0.4.6` 更新文案交接）
- **`archive/prompts/`**：早期 `0.2.x` 手工加载与更新提示词
  - [dsh-first-release-validation-prompt.md](archive/prompts/dsh-first-release-validation-prompt.md)（`0.2.1` 首期验证提示词）
  - [dsh-update-prompt.md](archive/prompts/dsh-update-prompt.md)（`0.2.5` 更新提示词）
- **`archive/validation/`**：`0.2.x`–`0.4.0` 历史版本验收、反馈与回归记录（共 27 份，含 `0.3.0.md`–`0.3.12.md`、`us1.md`–`us4-refresh.md`、`current-candidate.md`、`dsh-regression-prompt.md`、`remaining-work.md` 等）
