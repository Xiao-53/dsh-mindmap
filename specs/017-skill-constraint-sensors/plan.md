# Implementation Plan: 新版导图生成 Skill 分级约束与工具层确定性软告警闭环

**Branch**: `017-skill-constraint-sensors` | **Date**: 2026-12-01 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/specs/017-skill-constraint-sensors/spec.md`

## Summary

本规划落地“前馈分级约束 Skill + 工具层确定性非阻塞软告警传感器 + 离线量化体检基准”的三位一体优化方案：
1. 重构 `src/server/prompts/SKILL.md`（压缩核心能力与 5 类题材进 `<= 450` 字符的 `description` 适配 DSH 目录截断；前置三层自由度约束、6 类可混搭题材积木、6 项引擎物理对齐启发式、5 色继承与 14 图标语义、正文三级梯度、`dsh-plot` 二分边界与 3 组正反微对照；还原全部规范 LaTeX 公式并补入 P0 立即自修 / P1–P2 按需优化的软告警处置规则），通过 `src/server/prompts/authoring.ts` 保持 DSH 与 stdio MCP 双通路 100% 同源；
2. 新建纯函数共享质量引擎 `src/shared/map-quality.ts`（复用于工具层与离线脚本），并在 `src/server/tools/warnings.ts` 实现基于 `computedChanges` 的增量作用域收敛、两步建图第一步豁免、视觉等效宽度度量、`P0 → P1 → P2` 排序与 12 条上限截断（附 `warningsTruncated`），轻量接入 `src/server/tools/engine.ts` 的 `atlas_create` / `atlas_preview` / `atlas_apply`（零告警时省略字段、幂等重放一致）；
3. 交付零新增依赖、不打入插件产物的离线 Tier 1/Tier 3 自动体检脚本 `scripts/eval-mindmap.mjs`、12 题评测与人工验收文档 `docs/validation/017-skill-eval-rubric.md`，以及覆盖全部 9 项软告警正反例与 Skill 契约门禁的完整单元/集成测试。

## Technical Context

**Language/Version**: TypeScript 6.0（ESM，`--experimental-strip-types` 直接运行测试），Node.js `>= 24.9.0`  
**Primary Dependencies**: 仅复用既有依赖 `katex@0.19.1`（`src/shared/note-math.ts` 纯服务端渲染校验）、`marked@17.0.1`（`src/shared/note-markdown.ts` 词法分析）、`zod@4.6.6` 与 `@deepseek-ai/dsh-*` 宿主契约；**零新增依赖**  
**Storage**: 保持既有工作区文件存储（`dsh-knowledge-maps/<mapId>/map.json`、`notes/<nodeId>.md`、`layout.json` 与 `.drafts/`），不改变任何磁盘文件格式  
**Testing**: Node.js 内置 `node:test` + `node:assert/strict`（`tests/shared/*.test.ts` 与 `tests/integration/*.test.ts`）  
**Target Platform**: DSH Desktop `v0.2.2-rc.3` 原生插件服务端（Node/Cordis）+ 独立 stdio MCP 服务器（Windows 11 / 跨平台 Node）  
**Project Type**: DSH 原生插件 + 独立 MCP 服务端（同源引擎与同源提示词）  
**Performance Goals**: 单次软告警体检对常规 20–50 节点导图在 `< 20ms` 内同步完成（纯内存计算 + KaTeX 已有缓存），不引入额外磁盘 IO  
**Constraints**:
- `SKILL.md` frontmatter `description` 长度 `<= 450` 字符（低于 DSH 500 字符截断线）；
- `warnings` 严格非阻塞、零告警省略字段、超 12 条保留全部 `P0` 并截断低优先级附 `warningsTruncated`；
- 不改变 6 个对外工具签名与硬校验/删除预览/事务回滚机制；
- `scripts/eval-mindmap.mjs` 与 `docs/validation/` 不进入 `package.json` `files` 发布产物。  
**Scale/Scope**: 覆盖全部 9 项软告警（2 P0 + 4 P1 + 3 P2）、1 份重构 `SKILL.md`、1 个离线体检脚本、1 份 12 题验收基准文档与 4 组自动化测试文件更新/新增。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 宪章原则 | Phase 0 前核查 | Phase 1 设计后复核 |
|---|---|---|
| **I. 内容生成与界面实现职责分离** | PASS：新版 Skill 仅提供知识建模、版面启发式与写作规则，明确禁止模型计算坐标或生成 HTML/CSS/SVG 模板。 | PASS：所有物理边界均转化为内容粒度/字数/顺序启发式；工具层仅做只读质量检测，不触碰 `layout.json` 算法。 |
| **II. 独立数据与稳定身份** | PASS：不改变 `map.json` / `notes/*.md` / `layout.json` 契约；软告警绝不静默修复或篡改写回数据。 | PASS：`warnings` 仅附着在工具响应中；既有硬校验（ID 唯一、引用有效、顶层非法图块阻断）保持不变。 |
| **III. 用户控制发送与修改保护** | PASS：保留纯讨论不写盘、删除前预览确认、`insertNote` 不覆写等全部安全边界。 | PASS：软告警不绕过 `preview_required`、`approval_required` 或只读权限拦截；Skill 限制 P0 自修最多 1 轮，避免失控写入。 |
| **IV. 官方契约与最小实现** | PASS：零新增依赖，严格适配 DSH `dsh-tool-skill` 500 字符描述截断与双通路复用。 | PASS：纯函数集中在 `src/shared/map-quality.ts`，`engine.ts` 仅最小化挂载；无占位目录或冗余框架。 |
| **V. 一致呈现与可验证交付** | PASS：自动化测试与离线 Tier 1/Tier 3 脚本负责确定性核验，明确区分人工侧栏体验与未验收项。 | PASS：`docs/validation/017-skill-eval-rubric.md` 严格分离自动指标与真实 560px 侧栏人工复核，不虚报人工验收通过。 |

## Project Structure

### Documentation (this feature)

```text
specs/017-skill-constraint-sensors/
├── spec.md                              # 已澄清的功能规范
├── checklists/
│   └── requirements.md                  # 规范质量检查单（16/16 通过）
├── plan.md                              # 本文件（$speckit-plan 输出）
├── research.md                          # Phase 0 调研与关键设计决策
├── data-model.md                        # Phase 1 软告警、增量作用域与体检指标模型
├── quickstart.md                        # Phase 1 端到端验证与体检指南
├── contracts/
│   ├── skill-authoring-contract.md      # 新版 Skill 元数据、双通路与 8 节不变量契约
│   └── tool-warnings-contract.md        # 工具非阻塞 warnings[] 返回负载契约
└── tasks.md                             # Phase 2 输出（待 $speckit-tasks 生成）
```

### Source Code (repository root)

```text
src/
├── shared/
│   ├── map-quality.ts                   # [NEW] 纯函数质量分析引擎（视觉宽度、缩进图块、KaTeX、9项规则、Tier 1/3 指标）
│   ├── note-markdown.ts                 # [REUSE] lexNote / notePlots / inlineFormulaSpans / isFormula
│   └── note-math.ts                     # [REUSE] mathMarkup（纯服务端 KaTeX 同步渲染校验）
├── server/
│   ├── prompts/
│   │   ├── SKILL.md                     # [MODIFY] 新版分级约束与内容自适应 Skill（含公式还原与软告警处置）
│   │   └── authoring.ts                 # [VERIFY] 保持单段开篇替换与双通路同源复用
│   └── tools/
│       ├── warnings.ts                  # [NEW] 从 computedChanges 推导增量作用域、调用 map-quality 并执行排序与 12 条截断
│       └── engine.ts                    # [MODIFY] 在 atlas_create / atlas_preview / atlas_apply 附着可选 warnings 与 warningsTruncated

scripts/
└── eval-mindmap.mjs                     # [NEW] 无依赖离线 Tier 1 / Tier 3 体检脚本（不随插件产物打包）

docs/validation/
└── 017-skill-eval-rubric.md             # [NEW] 12 题分层评测集、Tier 2 盲评量表与 560px 侧栏人工验收清单

tests/
├── shared/
│   └── map-quality.test.ts              # [NEW] 9 项软告警正反例、视觉宽度、外层代码块防误报与 Tier 1/3 算法单测
└── integration/
    ├── host-contract.test.ts            # [MODIFY] 更新新版 Skill 不变量、description <= 450、双通路同源与示例公式校验
    ├── atlas-tools-internal.test.ts     # [MODIFY] 工具层增量告警、两步建图豁免、12条截断、零告警省略与重放一致集成测试
    └── mcp-server.test.ts               # [MODIFY] 验证 stdio MCP 通路透传 warnings 及新版 externalMindmapInstructions
```

**Structure Decision**: 延续既有单仓库分层（`src/shared` 纯无状态核心、`src/server` 工具与提示词、`scripts/` 离线辅助脚本、`docs/validation/` 验收文档、`tests/` 单元与集成测试）。将质量判定与指标计算放进 `src/shared/map-quality.ts`，使运行时工具软告警与离线体检脚本共用单一事实来源，避免规则漂移；`src/client/` 零改动，不干扰既有渲染与交互逻辑。

## Complexity Tracking

无宪章违例，无需额外复杂度豁免说明。
