# Quickstart Validation Guide: 统一轻量 DSL 导图工作流与专用草稿区

**Feature**: `015-unified-dsl-draft-workflow` | **Date**: 2026-11-29

本指南用于验证统一后的 6 工具纯文件轻量 DSL 工作流在 DSH 插件内核与独立 Stdio MCP Server 两端均按规范工作。工具参数与语法细节见 [atlas-tools.md](contracts/atlas-tools.md) 与 [atlas-dsl-grammar.md](contracts/atlas-dsl-grammar.md)。

---

## 1. 前置条件

- Node.js `>= 24.9.0`（本机已安装依赖 `node_modules/`）
- 工作区位于仓库根目录：`C:\Users\Xiao\.zeron\worktrees\learn\gentle-lynx`

---

## 2. 自动化验证命令

### 2.1 类型检查

```powershell
npm.cmd run typecheck
```

**预期结果**：`tsconfig.host.json`（含 `src/shared`、`src/server`、`src/mcp`）与 `tsconfig.client.json` 均 0 错误通过。

### 2.2 单元测试与集成测试

```powershell
node --experimental-strip-types --test tests/shared/dsl-and-drafts.test.ts tests/shared/legacy-migrate.test.ts tests/integration/host-contract.test.ts tests/integration/atlas-tools-internal.test.ts tests/integration/local-files.test.ts tests/integration/mcp-server.test.ts
```

**预期覆盖并全部通过的验收场景**：
1. **US1（自动建草稿区 + 轻量 DSL 建多层图 + `notesDir` 写正文）**：
   - `atlas_create` 接收 `dsl` 自动生成 `dsh-knowledge-maps/.drafts/YYYYMMDD-<导图主题简名>/map.atlas.md` 与空 `notes/` 目录（重名递增 `-2`、`-3`）；
   - 人为注入语法/端点错误时，正式目录零写入且返回精确行号与 `draftFile`，局部修复 `draftFile` 后改传 `dslFile` 重试同一 `operationId` 成功；
   - 往返回的 `notesDir` 写入含原生 LaTeX 与 `dsh-plot` 的 `.md` 文件并调 `atlas_apply` 成功提交；
   - `atlas_list` 与侧栏目录列举完全忽略 `.drafts/`。
2. **US2（实时只读转译 + 自动最小差异 + 空文件拦截 + 删除预览）**：
   - `atlas_read` 只读返回紧凑 `dsl`、分页 `notes`、`fingerprint` 与 `suggestedDraftDir`，磁盘零变更；
   - 仅传 `notesDir` 更新指定节点，其余节点正文、结构与手动坐标零变化；
   - 传新 `dsl` 更新结构时自动复用原关系 ID，不触发误删；
   - `notesDir` 中存在 0 字节/纯空白 `.md` 文件时直接报错拒绝；显式传 `removeNoteIds` 或删除节点/图块时，未预览被 `preview_required` 拦截，预览后带 `previewToken` 提交成功。
3. **US3（旧导图默认静默升级）**：
   - 对含旧 `v1`/`columns` 手动布局、旧 `dsh-plot` 与旧图片链接的旧图调 `atlas_read` 正常返回 DSL；
   - 执行一次常规 `atlas_apply`（不传迁移开关），同一次原子事务自动升为 `v2` 布局（保留手动坐标）并规范化旧图块与旧图片链接；损坏旧图块原样保留不阻断保存。
4. **US4（DSH 与 MCP 一致性 + 边界防护 + 侧栏 `insertNote`）**：
   - DSH 与 MCP 暴露完全相同的 6 工具名与紧凑扁平 schema（无 `anyOf`/`oneOf`/`const`，每项 `< 2 KB`）；
   - 越出 `.drafts/`、符号链接逃逸及纯随机乱码草稿子目录名在两端均被拒绝；
   - DSH 侧栏右键 `insertNote` 定位插入公式/图表通过回归验证；
   - 只读模式下 `atlas_create`/`atlas_apply` 在创建 `.drafts/` 前即返回 `permission_denied`。

### 2.3 构建与预览包检查

```powershell
npm.cmd run pack:plugin
tar -tzf dist/previews/xiao-53-dsh-mindmap-0.4.7-preview.8.tgz
```

**预期结果**：成功生成预览包，且包内仅包含 `LICENSE`、`README.md`、`cordis.yml`、`package.json`、`lib/index.js`、`lib/client.js`、`lib/typert.js`（不含 `src/mcp/` 或 `scripts/mcp-server.mjs`）。

---

## 3. 人工实测清单（实现交付后执行）

1. 在外部 Agent（反重力 / Zeron）重启 `dsh-mindmap` MCP 并新开对话，确认 6 个工具齐全且参数极简；
2. 投喂长文档测试新建多层子图（`atlas_create` 传 `dsl` → 自动创建 `.drafts/YYYYMMDD-<主题>/` → 写 `notesDir` → `atlas_apply`），确认不再出现行内大 JSON 失败或随机乱码目录名；
3. 在 DSH 安装 `0.4.7-preview.8` 预览包，打开同一工作区验证侧栏浏览、多层子图下钻、旧导图静默升级、`/mindmap` 统一体验以及侧栏右键定点插入公式/图表。
