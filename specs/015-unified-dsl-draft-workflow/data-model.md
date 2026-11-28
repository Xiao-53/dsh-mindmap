# Data Model: 统一轻量 DSL 导图工作流与专用草稿区

**Feature**: `015-unified-dsl-draft-workflow` | **Date**: 2026-11-29

---

## 1. 持久化存储实体（磁盘格式不变）

所有正式导图数据继续沿用 `docs/mindmap-storage-format.md` 定义的目录结构，本次不改变磁盘正式文件格式：

```text
<workspaceRoot>/dsh-knowledge-maps/
├── library.json                           # 目录索引与回收站记录（不变）
├── .drafts/                               # 专用一次性草稿区（扫描/侧栏/统计全部忽略）
│   └── YYYYMMDD-<导图主题简名>[-2|-3]/
│       ├── map.atlas.md                   # 轻量 Markdown DSL 结构草稿
│       └── notes/
│           └── <nodeId>.md                # 节点原生 Markdown 正文草稿（可选）
└── <mapId>/                               # 正式导图目录（不变）
    ├── map.json                           # 标准 KnowledgeMap JSON（schemaVersion: 1）
    ├── layout.json                        # 插件维护的排版布局（schemaVersion: 2）
    ├── notes/<nodeId>.md                  # 节点正式正文
    ├── assets/                            # 本地图片资源（按需）
    └── .transactions/                     # 原子事务锁与幂等回执
```

---

## 2. 核心领域模型与字段约束

### 2.1 草稿目录标识（`DraftDirectory`）

| 字段/属性 | 类型与格式 | 约束规则 |
| --- | --- | --- |
| 根位置 | `dsh-knowledge-maps/.drafts/` | 必须严格位于当前工作区真实路径内，禁止符号链接/Junction 逃逸 |
| 子目录名 | `YYYYMMDD-<topic>` 或 `YYYYMMDD-<topic>-<n>` | `YYYYMMDD` 为 8 位有效日期；`<topic>` 长度 1–40 字符，不含 `<>:"/\|?*` 及控制字符；同名递增后缀 `n >= 2`；**拒绝**标准 UUID、任意 `-` 分段为 `>=12` 位连续纯十六进制串，或单个不含 `-` 且混含字母与数字的 `>=16` 位 ASCII 连续串 |
| 结构草稿文件 | `<draftDir>/map.atlas.md`（或 `<draftDir>/*.md` 顶层文件） | 普通文件（非符号链接/目录），UTF-8（自动剥离 BOM），大小上限 **16 MiB** |
| 笔记草稿目录 | `<draftDir>/notes`（或 `<draftDir>` 内子目录） | 普通目录（非符号链接），仅读取顶层 `*.md` 普通文件；文件名去 `.md` 须匹配 `^[A-Za-z0-9_-]+$`；禁止 0 字节或纯空白内容；单文件上限 **4 MiB**，目录总量上限 **48 MiB** |

### 2.2 轻量 DSL 结构模型（`DslMapContent`）

与标准 `KnowledgeMap`（不含 `id`、`schemaVersion`、`notePath`）一一对应：

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `title` | `string` | 非空（trim 后长度 `>= 1`），来自首行 `# <标题>`（缺失时回退首个视图标题） |
| `rootViewId` | `string` | 首个 `## view` 的 ID，`^[A-Za-z0-9_-]+$` |
| `nodes` | `DslNode[]` | 每项含 `id`、`title`（非空）、`summary`（字符串，可空）、`category`（`blue\|sage\|plum\|gold\|terra`）、`icon`（14 种枚举之一）、可选 `childViewId`；节点 ID 全局唯一 |
| `views` | `View[]` | 每项含 `id`、`title`、`parentViewId`（根为 `null`，其余最终可达根且无环）、可选 `centerNodeId`（与所属节点 `childViewId` 双向一致）、`groups`、`occurrences`（视图内不重复）、`relationIds`（两端点均在本视图 `occurrences`） |
| `relations` | `Relation[]` | 每项含 `id`、`fromNodeId`、`toNodeId`、`type`（`dependency\|supplement`）、可选 `label`；允许知识关系成环 |

### 2.3 草稿端口接口（`DraftPort`）

挂载于 `AtlasToolEnv.drafts`，屏蔽 DSH `ctx.fs` 与独立 MCP `node:fs` 差异：

| 方法 | 读写属性 | 职责与行为 |
| --- | --- | --- |
| `suggestDraftDir(topic)` | 只读 | 列举 `.drafts/`（不存在视为空），按 `YYYYMMDD-<topic>` + `-2`/`-3` 计算下一个可用相对路径，不写盘 |
| `saveDslDraft(topic, dslText)` | 写入（仅非只读模式调用） | 原子抢占下一个可用 `YYYYMMDD-<topic>[-n]` 子目录，以 `createIfAbsent` 写入 `map.atlas.md` 并创建空 `notes/` 目录，返回 `{ draftDir, draftFile, notesDir }`（工作区相对 POSIX 路径） |
| `readDslFile(rawPath)` | 只读 | 校验真实路径严格位于 `<workspace>/dsh-knowledge-maps/.drafts/<合规子目录>/` 内、为普通文件且 `<= 16 MiB`，返回 `{ text, draftDir, draftFile }` |
| `readNotesDir(rawPath)` | 只读 | 校验真实路径严格位于 `<workspace>/dsh-knowledge-maps/.drafts/<合规子目录>/` 内、为普通目录，读取全部顶层 `*.md` 普通文件，校验文件名、非空内容、单文件 `<= 4 MiB` 与总量 `<= 48 MiB`，返回 `{ notes, draftDir, notesDir }` |

### 2.4 单点正文插入载荷（`InsertNotePayload`）

用于 `atlas_preview` / `atlas_apply` 的 `insertNote` 字段（专供 DSH 侧栏编辑态右键锚点）：

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `nodeId` | `string` | `^[A-Za-z0-9_-]+$`，须与 `anchor.nodeId` 一致 |
| `anchor` | `NoteAnchor` | 与 `src/shared/note-position.ts` 的 `noteAnchorSchema` 一致，`anchor.mapId` 须等于目标 `mapId` |
| `kind` | `'inline_formula' \| 'display_formula' \| 'plot'` | 严格枚举 |
| `markdown` | `string` | 长度 `1 .. 136*1024`，单块合法公式或单个 `dsh-plot` 围栏 |

---

## 3. 状态流转（State Transitions）

### 3.1 新建导图状态流（`atlas_create`）

```text
[1] AI 传 { operationId, dsl }
      │
      ├── readOnly === true ──▶ 立即拒绝 (permission_denied)，不建 .drafts/
      │
      ▼
[2] 工具自动创建 .drafts/YYYYMMDD-<主题>/ (map.atlas.md + notes/)
      │
      ▼
[3] 解析 DSL + (可选读取 notesDir) + 全量结构/图块/overlay 校验
      │
      ├── 校验失败 ──▶ 返回 invalid_data + 行号/文件诊断 + { draftDir, draftFile, notesDir }
      │                （正式目录零写入；AI 局部 edit_file(draftFile) 后改传 dslFile 重试同一 operationId）
      │
      ▼
[4] 原子事务写入 dsh-knowledge-maps/<mapId>/
      │
      └── 成功 ──▶ 返回 { status: 'success', mapId, operationId, fingerprint, affectedIds, draftDir, notesDir }
                   （草稿目录原样保留，不自动删除）
```

### 3.2 修改导图状态流（`atlas_apply` / `atlas_preview`）

```text
[1] AI 先调 atlas_read({ mapId }) ──▶ 获取 { dsl, notes, fingerprint, suggestedDraftDir }（纯只读）
      │
      ▼
[2] AI 调 atlas_apply({ mapId, expectedFingerprint, operationId, dsl|dslFile?, notesDir?, removeNoteIds?, insertNote? })
      │
      ├── readOnly === true ──▶ 立即拒绝 (permission_denied)，不建 .drafts/
      ├── 若传了行内 dsl ──▶ 工具自动保存为 .drafts/YYYYMMDD-<主题>[-n]/map.atlas.md + notes/
      │
      ▼
[3] 校验 expectedFingerprint + 编译 DSL diff / 校验 notesDir(拒空文件) / 校验 removeNoteIds / 校验 insertNote
    + 自动规划 planLegacyMapMigration（默认静默升级，损坏旧图块原样保留）
      │
      ├── 校验失败 ──▶ 返回错误 + 诊断（若刚保存了草稿则附带 draftFile/notesDir）
      ├── 无任何结构/正文/旧格式变化 ──▶ 返回 { status: 'success', noChange: true, fingerprint }
      ├── removals 非空且无有效 previewToken ──▶ 返回 preview_required（附 draftFile/notesDir）
      │                                          AI 用同一 dslFile/notesDir/removeNoteIds 调 atlas_preview（只读）
      │                                          取得 previewToken 后再调 atlas_apply
      │
      ▼
[4] DSH 宿主若 removals 非空则请求宿主授权 → 原子事务落盘（含默认旧格式升级）
      │
      └── 成功 ──▶ 返回 { status: 'success', mapId, operationId, fingerprint, affectedIds, draftDir?, notesDir? }
```
