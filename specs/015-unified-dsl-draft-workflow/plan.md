# Implementation Plan: 统一轻量 DSL 导图工作流与专用草稿区

**Branch**: `015-unified-dsl-draft-workflow` | **Date**: 2026-11-29 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/015-unified-dsl-draft-workflow/spec.md`

## Summary

将 DSH 内置思维导图工具（`src/server/tools/index.ts`）与外部本地 Stdio MCP Server（`src/mcp/server.ts`）彻底统一为唯一一套 6 工具轻量 Markdown DSL + 专用草稿区工作流：
- 将轻量 DSL 编译器（`parseAtlasDsl`、`formatAtlasDsl`、`diffMapToChanges`）下沉至 `src/shared/dsl.ts` 并补齐特殊字符无损往返转义，新增 `src/shared/draft-paths.ts` 统一负责 `.drafts/YYYYMMDD-<导图主题简名>[-n]` 的命名生成、防乱码校验与路径规范化；
- 在 `AtlasToolEnv` 中引入宿主无关的 `DraftPort`（DSH 侧用 `ctx.fs` 实现，MCP 侧用 `node:fs` 实现），由 `AtlasToolEngine` 统一接管 6 个工具的全部业务逻辑；
- 轻量 `dsl` 可直接传入 `atlas_create` / `atlas_apply`，工具自动在 `dsh-knowledge-maps/.drafts/YYYYMMDD-<导图主题简名>/` 落盘 `map.atlas.md` 并建好 `notes/` 目录，校验失败返回 `draftFile` 与精确行号供 AI 局部修改后传 `dslFile` 重试；长正文禁止行内批量传参，统一通过 `notesDir` 原生 `.md` 文件提交（空 `.md` 文件直接报错，清空正文须走显式 `removeNoteIds` + 预览保护）；
- `atlas_read` 与 `atlas_preview` 保持严格只读，`atlas_read` 默认直接实时转译返回紧凑 `dsl` 与 `suggestedDraftDir`；`atlas_apply` 默认在同一次原子事务中静默升级旧格式导图，并保留 DSH 侧栏右键专用的 `insertNote` 入口；
- 磁盘正式存储格式（`map.json` + `notes/*.md` + `layout.json`）与侧栏 UI 零破坏，`.drafts/` 被所有地图列表与容量统计显式忽略且不自动删除草稿，DSH 内置 `SKILL.md`、MCP `instructions` 与外部全局 Skill 共享同一事实来源。

## Technical Context

**Language/Version**: TypeScript（Node.js `>=24.9.0`，原生 `--experimental-strip-types` 直接运行 `.ts`；esbuild 打包 ESM/CJS 插件产物）

**Primary Dependencies**: `zod` v4（运行时 schema 校验与 JSON Schema 转换）、`@deepseek-ai/cordis`、`@deepseek-ai/dsh-fs`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-sandbox`、`@deepseek-ai/dsh-user-approval`（零新增第三方依赖）

**Storage**: 工作区本地文件 `dsh-knowledge-maps/`（正式地图目录 `<mapId>/map.json`、`notes/*.md`、`layout.json`、`assets/`、`.transactions/` 保持不变；新增专用只读归档草稿区 `dsh-knowledge-maps/.drafts/YYYYMMDD-<topic>[-n]/`）

**Testing**: Node.js 原生测试运行器 `node --experimental-strip-types --test`（覆盖 `tests/shared/*.test.ts` 与 `tests/integration/*.test.ts`）

**Target Platform**: Windows 11 / POSIX 桌面端（DSH `v0.2.2-rc.3` 原生侧栏插件 + 独立本地 Stdio MCP Server）

**Project Type**: DSH 插件（Host Server + React Client）与仓库内独立自用 Stdio MCP Server

**Performance Goals**: 单次 40–60 节点、3 层子图的 DSL 解析/导出/差异计算 `< 20ms`；同等导图 DSL 结构文本较原完整 JSON 减少 `>= 55%` 字符数；全量 6 工具 schema 每项 `< 2 KB`

**Constraints**: 不增加新工具（严格 6 个）；不新增运行时依赖；不改动 `package.json` `files` 打包白名单（不将 `src/mcp/` 编入 DSH 插件包）；不破坏 DSH 侧栏 UI、`map-service.ts`、`edit-service.ts` 与旧导图兼容；DSH 侧所有文件读写必须走官方 `ctx.fs` 契约，不绕过沙箱

**Scale/Scope**: 单视图默认 20 节点（可读性上限），全图总节点数与子图下钻层数无硬上限；草稿限制：单结构文件 `<= 16 MiB`、单笔记文件 `<= 4 MiB`、单次 `notesDir` 总量 `<= 48 MiB`

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 宪章原则 | Phase 0 评估 | Phase 1 设计后复核 | 说明 |
| --- | --- | --- | --- |
| **I. 内容生成与界面实现职责分离** | PASS（带措辞注记） | PASS | 模型仍只输出知识结构与 Markdown 正文，绝不触碰 HTML/CSS/坐标/`layout.json`；磁盘落盘仍为 `map.json` + 独立 Markdown 笔记。宪章第一条“输出仅限 JSON 知识结构”在本次升级为“轻量 DSL 编译到 `map.json`”，已在 `spec.md` Assumptions 显式记录，后续按需走宪章修订流程，不在实现中静默改宪章。 |
| **II. 独立数据与稳定身份** | PASS | PASS | 正式导图目录、`map.json`、`layout.json`、稳定 ID、手动排版保留、共享节点复用及无效数据报错不静默改写全部保持不变；`.drafts/` 在列表/诊断/容量中彻底隔离。 |
| **III. 用户控制发送与修改保护** | PASS | PASS | 乐观版本指纹、删除预览令牌 + DSH 宿主授权、多文件原子事务回滚全部保留；接口层强约束阻断行内大正文与空 `.md` 误删，不把提示词当作校验或防呆手段。 |
| **IV. 官方契约与最小实现** | PASS | PASS | 维持 6 个工具、零新增依赖；DSH 草稿读写严格使用 `ctx.fs`（不绕过沙箱）；不引入 `atlas_draft` 或冗余抽象。 |
| **V. 一致呈现与可验证交付** | PASS | PASS | DSH 与 MCP 共用同一套工具契约、DSL 编译器与 `SKILL.md`；不硬编码子图层数上限；每个故事均附可独立运行的自动化验证与明确的手工验收清单。 |

## Project Structure

### Documentation (this feature)

```text
specs/015-unified-dsl-draft-workflow/
├── plan.md                         # 本技术规划文档
├── research.md                     # Phase 0 调研与技术决策
├── data-model.md                   # Phase 1 领域模型、约束与状态流转
├── quickstart.md                   # Phase 1 端到端验证指南
├── contracts/
│   ├── atlas-tools.md              # 统一 6 工具 JSON Schema 与错误/成功响应契约
│   └── atlas-dsl-grammar.md        # 轻量 Markdown DSL 语法、转义与差异语义契约
├── checklists/
│   └── requirements.md             # 规范质量核验清单（16/16 通过）
└── tasks.md                        # Phase 2 实施任务清单（由 $speckit-tasks 生成）
```

### Source Code (repository root)

```text
src/
├── shared/
│   ├── dsl.ts                      # [NEW] 从 src/mcp/dsl.ts 迁入并补齐无损往返转义（|, 多行摘要, 空分组）
│   └── draft-paths.ts              # [NEW] .drafts/ 目录常量、YYYYMMDD-<主题> 命名生成、防乱码校验与边界解析
├── server/
│   ├── map-files.ts                # [MODIFY] 导出 DRAFTS_DIR = '.drafts'，list()/listMaps()/listMapHeaders() 过滤 .drafts
│   ├── prompts/
│   │   ├── SKILL.md                # [MODIFY] 统一为唯一一套轻量 DSL + .drafts/ + notesDir 编写规范
│   │   └── authoring.ts            # [MODIFY] 保持解析 SKILL.md，微调 externalMindmapInstructions 首段引导语
│   └── tools/
│       ├── schemas.ts              # [MODIFY] 保留内部 changesSchema 给 candidate.ts，新增统一对外 6 工具 Zod schema
│       ├── draft-storage.ts        # [NEW] DSH ctx.fs 实现的 DraftPort（沙箱边界、自动建草稿、空文件拦截）
│       ├── engine.ts               # [MODIFY] 接入 DraftPort 与 src/shared/dsl.ts，统一 6 工具逻辑与默认旧图静默升级
│       └── index.ts                # [MODIFY] DSH 工具注册接入 DraftPort 与统一扁平参数转换
└── mcp/
    ├── dsl.ts                      # [DELETE] 迁至 src/shared/dsl.ts 后删除重复文件
    ├── node-storage.ts             # [MODIFY] port.list() 过滤 .drafts；实现 Node 版 DraftPort（realpath + lstat 边界）
    ├── schema.ts                   # [MODIFY] 精简为统一 6 工具极简扁平 JSON Schema（每项 < 2 KB）
    └── server.ts                   # [MODIFY] 删去重复 DSL/diff/payloadFile 逻辑，薄封装直接委托 AtlasToolEngine

tests/
├── shared/
│   └── dsl-and-drafts.test.ts      # [NEW] DSL 无损往返（含 |、多行摘要、空分组、3层子图）、diff 复用与草稿命名/防乱码单测
└── integration/
    ├── atlas-tools-internal.test.ts # [MODIFY] 适配统一 DSL + .drafts/ + notesDir + insertNote 契约，保留回滚/授权/幂等测试
    ├── host-contract.test.ts       # [MODIFY] 同步校验统一 SKILL.md 关键规则与构建产物
    ├── local-files.test.ts         # [MODIFY] 验证真实 DSH LocalFileSystem 下 .drafts/ 扫描隔离与草稿读写
    └── mcp-server.test.ts          # [MODIFY] 适配统一 6 工具契约：dsl 自动建草稿、报错 draftFile 局部重试、notesDir 拒空文件、默认旧图静默升级

（同步外部用户配置，不入库）
C:/Users/Xiao/.gemini/config/skills/mindmap/SKILL.md  # 与 src/server/prompts/SKILL.md 保持单一事实来源同步
```

**Structure Decision**: 沿用仓库既有的 `src/shared/`（纯共享逻辑）、`src/server/`（DSH 宿主服务端与工具引擎）、`src/mcp/`（独立本地 MCP 适配器，不进入插件打包清单）与 `tests/` 分层，不新增顶层目录、不拆分独立包、不改动 `src/client/` 侧栏 UI。

## Complexity Tracking

无宪章违规项，无需额外复杂性豁免。
