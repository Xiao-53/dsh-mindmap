# Interface Contract: 统一 6 工具契约（DSH 与 MCP 一致）

**Feature**: `015-unified-dsl-draft-workflow` | **Date**: 2026-11-29

DSH 插件（`src/server/tools/index.ts`）与独立本地 Stdio MCP Server（`src/mcp/server.ts`）共用同一份工具名称、参数结构、校验规则与响应格式。所有工具的 JSON Schema 均为扁平紧凑结构（不含 `anyOf`、`oneOf`、`const`、`$defs`、`$ref`）。

---

## 1. `atlas_list`

- **Annotations**: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`
- **Input Schema**:
  ```json
  {
    "type": "object",
    "properties": {},
    "additionalProperties": false
  }
  ```
- **Output**:
  ```json
  {
    "status": "success",
    "maps": [{ "id": "map-...", "title": "化工原理第六章·蒸馏" }],
    "diagnostics": [],
    "incompleteCreates": []
  }
  ```
- **Contract Guarantee**: `dsh-knowledge-maps/.drafts` 永不出现在 `maps`、`diagnostics` 或 `incompleteCreates` 中。

---

## 2. `atlas_read`

- **Annotations**: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`
- **Input Schema**:
  ```json
  {
    "type": "object",
    "properties": {
      "mapId": { "type": "string" },
      "nodeIds": { "type": "array", "items": { "type": "string" } },
      "viewIds": { "type": "array", "items": { "type": "string" } },
      "query": { "type": "string" },
      "cursor": { "type": "string" }
    },
    "required": ["mapId"],
    "additionalProperties": false
  }
  ```
- **Output**:
  ```json
  {
    "status": "success",
    "mapId": "map-...",
    "title": "化工原理第六章·蒸馏",
    "dsl": "# 化工原理第六章·蒸馏\n\n## view overview | 第六章总览\n...",
    "notes": { "vle-basic": "## 气液相平衡\n..." },
    "fingerprint": "<sha256>",
    "notesTotal": 35,
    "nextCursor": "<base64url | null>",
    "suggestedDraftDir": "dsh-knowledge-maps/.drafts/20261129-化工原理第六章-蒸馏-2"
  }
  ```
- **Contract Guarantee**: 严格只读，不创建 `.drafts/` 目录，不改写任何旧格式文件。

---

## 3. `atlas_create`

- **Annotations**: `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`
- **Input Schema**:
  ```json
  {
    "type": "object",
    "properties": {
      "operationId": { "type": "string", "description": "本次创建的幂等操作 ID（同请求重试保持不变）" },
      "dsl": { "type": "string", "description": "轻量 Markdown DSL 结构文本（与 dslFile 二选一）；工具会自动存为 .drafts/YYYYMMDD-<主题>/map.atlas.md 并建好 notes/ 目录" },
      "dslFile": { "type": "string", "description": "位于 dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径（与 dsl 二选一，校验失败修复草稿后传此项重调）" },
      "notesDir": { "type": "string", "description": "可选：位于 dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/ 内的原生 Markdown 笔记目录路径（按 <nodeId>.md 读取，禁止空文件）" }
    },
    "required": ["operationId"],
    "additionalProperties": false
  }
  ```
- **Runtime Mutual Exclusion**: `dsl` 与 `dslFile` 必须恰好提供其一；彻底不接受 `content`、`notes`、`noteEntries`、`payloadFile`。
- **Success Output**:
  ```json
  {
    "status": "success",
    "operationId": "create-distillation-01",
    "mapId": "map-...",
    "affectedIds": ["vle-basic", "..."],
    "fingerprint": "<sha256>",
    "draftDir": "dsh-knowledge-maps/.drafts/20261129-化工原理第六章-蒸馏",
    "notesDir": "dsh-knowledge-maps/.drafts/20261129-化工原理第六章-蒸馏/notes",
    "summary": "思维导图已创建"
  }
  ```
- **Error Output（传 `dsl` 自动落盘后校验失败时）**:
  ```json
  {
    "status": "invalid_data",
    "message": "DSL 第 12 行：视图 overview 的连线 a -> b 存在未出现在本视图的端点",
    "diagnostics": [{ "path": "dsl:12", "code": "invalid_dsl", "message": "..." }],
    "draftDir": "dsh-knowledge-maps/.drafts/20261129-化工原理第六章-蒸馏",
    "draftFile": "dsh-knowledge-maps/.drafts/20261129-化工原理第六章-蒸馏/map.atlas.md",
    "notesDir": "dsh-knowledge-maps/.drafts/20261129-化工原理第六章-蒸馏/notes"
  }
  ```

---

## 4. `atlas_preview`

- **Annotations**: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`
- **Input Schema**:
  ```json
  {
    "type": "object",
    "properties": {
      "mapId": { "type": "string" },
      "expectedFingerprint": { "type": "string", "minLength": 1 },
      "dsl": { "type": "string", "description": "可选：修改后的轻量 Markdown DSL 文本（与 dslFile 二选一；本工具只读不落盘）" },
      "dslFile": { "type": "string", "description": "可选：位于 .drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径" },
      "notesDir": { "type": "string", "description": "可选：位于 .drafts/YYYYMMDD-<主题>/ 内的局部节点笔记目录路径" },
      "removeNoteIds": { "type": "array", "items": { "type": "string" }, "description": "可选：显式清空正文的节点 ID 列表" },
      "insertNote": {
        "type": "object",
        "description": "可选（与 dsl/dslFile/notesDir/removeNoteIds 互斥）：仅用于 DSH 侧栏右键正文位置引用定点插入单个公式或图表",
        "properties": {
          "nodeId": { "type": "string" },
          "anchor": { "type": "object" },
          "kind": { "type": "string", "enum": ["inline_formula", "display_formula", "plot"] },
          "markdown": { "type": "string", "minLength": 1 }
        },
        "required": ["nodeId", "anchor", "kind", "markdown"],
        "additionalProperties": false
      }
    },
    "required": ["mapId", "expectedFingerprint"],
    "additionalProperties": false
  }
  ```
- **Success Output**:
  ```json
  {
    "status": "preview",
    "previewToken": "<uuid>",
    "affectedIds": ["..."],
    "removals": ["节点 old-node", "笔记 old-node"],
    "summary": "候选已校验，尚未保存"
  }
  ```

---

## 5. `atlas_apply`

- **Annotations**: `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true`, `openWorldHint: false`
- **Input Schema**: 与 `atlas_preview` 完全一致，额外增加：
  - `operationId`（`string`，必填）
  - `previewToken`（`string`，可选；存在删除影响时必填）
- **Behavior Highlights**:
  - 至少提供 `dsl`、`dslFile`、`notesDir`、`removeNoteIds`（非空）或 `insertNote` 之一；
  - `insertNote` 与其余修改参数互斥；`dsl` 与 `dslFile` 互斥；`notesDir` 中节点 ID 与 `removeNoteIds` 互斥；
  - 非只读模式下传 `dsl` 时自动保存为 `.drafts/YYYYMMDD-<主题>[-n]/map.atlas.md` 并建 `notes/`；遇错误或 `preview_required` 时在错误 JSON 中返回 `draftDir`、`draftFile`、`notesDir`；
  - 非只读模式下提交任意合法修改时，**默认自动静默升级旧格式**（`v1`/`columns` 布局、旧 `dsh-plot`、旧图片链接）。
- **Success Output**:
  ```json
  {
    "status": "success",
    "operationId": "edit-distillation-01",
    "mapId": "map-...",
    "affectedIds": ["..."],
    "fingerprint": "<sha256>",
    "draftDir": "dsh-knowledge-maps/.drafts/20261129-化工原理第六章-蒸馏-2",
    "notesDir": "dsh-knowledge-maps/.drafts/20261129-化工原理第六章-蒸馏-2/notes",
    "summary": "变更已保存"
  }
  ```

---

## 6. `atlas_cleanup_create`

- **Annotations**: `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true`, `openWorldHint: false`
- **Input Schema**:
  ```json
  {
    "type": "object",
    "properties": {
      "mapId": { "type": "string" },
      "operationId": { "type": "string" }
    },
    "required": ["mapId", "operationId"],
    "additionalProperties": false
  }
  ```
- **Contract Guarantee**: 与现有实现保持一致，绝不删除完整地图、活动事务或 `.drafts/` 目录。
