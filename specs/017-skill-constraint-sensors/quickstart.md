# Quickstart Validation Guide: 新版 Skill 分级约束与工具层确定性软告警闭环

**Feature**: `017-skill-constraint-sensors`  
**References**: [data-model.md](./data-model.md) · [tool-warnings-contract.md](./contracts/tool-warnings-contract.md) · [skill-authoring-contract.md](./contracts/skill-authoring-contract.md)

## 前置条件

- Node.js `>= 24.9.0`（支持 `--experimental-strip-types` 与内置 `node:test`）
- 已安装项目依赖（`npm.cmd ci` 或现有 `node_modules/`）

## 场景 1：类型检查、构建与全量单元/集成测试

验证新版 `SKILL.md` 契约门禁（`description <= 450`、双通路同源、DSL 与公式解析无错）、纯质量分析引擎（视觉宽度、缩进 `dsh-plot`、KaTeX、拓扑与分级规则）及工具层 `warnings` 集成行为：

```powershell
npm.cmd run typecheck
npm.cmd test
```

**预期结果**：
- `tsconfig.host.json` 与 `tsconfig.client.json` 零报错通过；
- `tests/shared/map-quality.test.ts` 覆盖全部 9 项软告警正例与防误报反例（外层代码块演示 `dsh-plot`、公式源码视觉等效宽度、两步建图第一步豁免、超过 12 条按 `P0 → P1 → P2` 截断并输出 `warningsTruncated`）；
- `tests/integration/host-contract.test.ts` 通过 `mindmapDescription.length <= 450`、核心规则关键词、双通路 `externalMindmapInstructions` 同源及示例 DSL/KaTeX 解析校验；
- `tests/integration/atlas-tools-internal.test.ts` 与 `tests/integration/mcp-server.test.ts` 验证 `atlas_create`/`atlas_preview`/`atlas_apply` 的非阻塞 `warnings`、局部修改增量范围、合规导图零 `warnings` 字段省略及同 `operationId` 幂等重放一致。

## 场景 2：离线 Tier 1 / Tier 3 导图自动体检脚本

对工作区中已落盘的单个或多个导图目录运行离线体检脚本（支持单图 Tier 1 与多图批次 Tier 3 拓扑离散度）：

```powershell
node --experimental-strip-types scripts/eval-mindmap.mjs dsh-knowledge-maps/<mapId-1> dsh-knowledge-maps/<mapId-2>
node --experimental-strip-types scripts/eval-mindmap.mjs dsh-knowledge-maps/<mapId-1> --json
```

**预期结果**：
- 终端清晰输出每张导图的 Tier 1 指标（静默坏块数、无效 KaTeX 数、视图/分组物理健康率、卡片与边标签视觉适配率、非单色视图率、图标种类数、父节点正文覆盖率、零边/超载计数）及全量软告警明细；
- 多图输入时额外输出 Tier 3 汇总（分组标题套壳率与 7 维 Z-score 标准化跨题材拓扑离散度）；
- `--json` 模式输出结构化 JSON，便于维护者做 A/B 多轮对比记录。

## 场景 3：打包产物隔离核对与人工 A/B 验收准备

完成代码改动后按仓库约定生成预览包并核对离线评测脚本未打入产物：

```powershell
npm.cmd run pack:plugin
```

**预期结果**：
- `lib/index.js` 内嵌新版 `SKILL.md` 并包含软告警能力；
- 产出的预览包仅包含 `package.json` `files` 白名单内容，不包含 `scripts/eval-mindmap.mjs` 与 `docs/validation/017-skill-eval-rubric.md`；
- 后续在真实模型与 DSH 桌面侧栏（560px 窄栏）按 `docs/validation/017-skill-eval-rubric.md` 执行 12 题 A/B 对照与 Tier 2 人工验收。
