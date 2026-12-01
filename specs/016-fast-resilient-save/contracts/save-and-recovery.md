# Contracts: 高速保存、条件刷新与异常恢复契约

**Feature**: `016-fast-resilient-save` | **Date**: 2026-12-01

本契约基于现有 `MapService`（`src/server/map-service.ts`）与 `HostAdapter`（`src/client/host-adapter.ts`）进行向后兼容扩展，不改动既有 6 个 AI 导图工具与磁盘正式存储格式，并尽量复用现有前端界面组件。

---

## 1. 服务端 RPC 契约扩展（`MapService.request`）

### 1.1 `op: 'read'` 新增条件读取支持（消除自触发重载）

**Request（向后兼容）**：
```ts
{
  op: 'read'
  mapId: string
  expectedWorkspaceKey?: string
  omitResources?: boolean
  ifNoneMatch?: string // 新增可选：客户端当前 baseline.fingerprint
}
```

**Response**：
- 当未传 `ifNoneMatch` 或磁盘当前指纹与 `ifNoneMatch` 不同：与既有契约完全一致，返回完整 `MapSnapshot`。
- 当传入 `ifNoneMatch` 且服务端经验证确认当前指纹完全一致：返回轻量结果：
```ts
{
  notModified: true
  fingerprint: string
}
```
> 客户端 `HostAdapter.readIfChanged`（供 `host.watch` 回调使用）识别 `notModified: true` 后直接静默跳过状态更新与 `setLoading`，不触发整图重绘；常规 `host.read()` 保持严格只读且不传 `ifNoneMatch`。

---

### 1.2 `op: 'commitEdit'` 分层提交流程契约

**Request / Response**：保持既有 `commitEditSchema` 与返回字段 `{ operationId, committedFingerprint, noChange, snapshot }` 完全不变。

**服务端执行分级规则**：
1. 校验请求体大小、工作区边界、会话可写策略及回收站状态；
2. 查重放：依次检查 `.transactions/active.json`（若存在则先尝试无损 `recoverMapSafe`，恢复失败抛 `recovery_required`）、磁盘 `.transactions/<operationId>/result.json` 与进程内 `MemoryReceiptEntry`；
3. 读取/验证基线快照：优先命中 `VerifiedSnapshotEntry` 缓存并执行并发 `port.verify`（核对全部文件 `version` + `identity` + 锁文件缺席）；未命中则执行并发优化版 `readSnapshot`；核对 `snapshot.fingerprint === req.expectedFingerprint`；
4. 在内存中构建变更集合 `files` 与候选校验（不再触发第二次全图 `readSnapshot`）；
5. **写入分级**：
   - **单文件快速路径**（`mutations.length === 1` 且目标非 `assets/*.image.json` 且为纯 `layout.json` 更新/首次创建，或仅更新既有 `notes/<id>.md`）：
     - 确认 `.transactions/active.json` 与 `.transactions/purge.json` 缺席；
     - 调用单次条件写 `txPort.put(change.path, change.after, change.before?.version ?? null)` 获取 `writtenVersion`；
     - 并发 `port.verify` 复核其余未改文件未在写入期间变化；
     - 内存增量计算新 `files` 与 `committedFingerprint`，写入 `MemoryReceiptEntry` 与 `VerifiedSnapshotEntry` 缓存，直接返回 `{ operationId, committedFingerprint, noChange: false, snapshot }`；
   - **多文件完整事务路径**（`mutations.length > 1`，或含新增图片资产，或涉及删除/新建笔记文件）：
     - 走完整 `Transactions.commit()`；
     - 事务内 `verify` 改为并发 `port.verify` 核对基线版本（替代全图 `readSnapshot`）；
     - 事务内 `finalize` 改为核对写入文件 + 并发 `port.verify` 未改文件并内存增量计算新 `committedFingerprint`（替代全图 `readSnapshot`）；
     - 提交后直接构造并返回最新 `snapshot` 并刷新缓存（替代提交后第 5 次全图 `readSnapshot`）。

---

### 1.3 新增 `op: 'recoverMap'`（自动无损恢复 + 损坏锁定受控解锁）

**Request**：
```ts
{
  op: 'recoverMap'
  mapId: string
  expectedWorkspaceKey: string
  mode?: 'safe' | 'force_unlock' // 默认 'safe'
  omitResources?: boolean        // 默认 true
}
```

**前置检查**：
- 纳入 `writes` 权限集合：要求来源会话存在、非 `read-only` 且工作区未变化；
- 串行排入 `serializeMap(`${wsKey}\0${req.mapId}`)`，绝不与同图的在途 `commitEdit` / `purge` / `migrateLegacy` 并发冲突；
- 允许对回收站 `deletedMapIds` 中导图执行恢复（仅拒绝已彻底清理的 `purgedMapIds`）；`purgeMap` 在遇锁时亦自动先调用内部 `safe` 恢复，无需回收站额外新 UI。

**Response**：
```ts
{
  outcome: 'already_clean' | 'rolled_back' | 'finalized' | 'unlocked' | 'manual_unlock_required'
  message: string
  snapshot?: MapSnapshot
  affectedPaths?: string[]
  canForceUnlock?: boolean
  purgePending?: boolean
}
```

---

### 1.4 `op: 'editStatus'` 兼容内存回执

- 先检查 `.transactions/active.json`（存在抛 `recovery_required`）；
- 先查磁盘 `.transactions/<operationId>/result.json`，未命中再查进程内 `MemoryReceiptEntry`；
- 命中且 `requestDigest` 一致、且当前磁盘指纹等于 `committedFingerprint` 时返回 `state: 'committed'`；`requestDigest` 不一致抛 `operation_conflict`；磁盘已有后续版本抛 `version_conflict`。

---

## 2. 客户端 `HostAdapter` 与最小化 UI 交互契约

### 2.1 `HostAdapter` 新增可选方法

```ts
export interface HostAdapter {
  // ...既有方法保持不变
  readIfChanged?(
    mapId: string,
    knownFingerprint: string,
    signal: AbortSignal,
    expectedWorkspaceKey?: string,
    options?: { omitResources?: boolean },
  ): Promise<{ notModified: true; fingerprint: string } | { notModified: false; snapshot: MapSnapshot }>

  recoverMap?(
    mapId: string,
    workspaceKey: string,
    signal: AbortSignal,
    mode?: 'safe' | 'force_unlock',
  ): Promise<RecoverMapResult>
}
```

### 2.2 同图交互与跨图拦截边界契约

| 用户操作 | 所属类别 | 行为契约 |
| --- | --- | --- |
| 点击节点、打开详情、关闭详情、按 `Esc`、点击空白取消选中、点击关联胶囊、双击进子图、面包屑/搜索同图跳转 | 同图常规操作 | 若存在合法草稿，同步落入本地 `working` 并触发后台保存，**立即执行画面操作**，不 `await flush()`，不弹阻断框 |
| 点击详情底部“完成”按钮 | 退出编辑态 | 若标题有效：同步 `finishInput()` + 后台 `save()` + 立即切回阅读态；若标题为空：直接弹出禁止空命名提示并保持编辑态等待补填 |
| 点击“← 全部导图”、切换其他导图、关闭侧栏页签 | 跨图离开 | 经过 `doc.guard()`：仅在存在未保存内容或未解决保存异常时先尝试 `flush()`，失败或冲突则弹出既有离开处理对话框 |
| 点击导出离线 HTML | 依赖落盘版本 | 若有未落盘修改先尝试 `flush()`，失败时提示并拒绝导出不完整/过期草稿 |

### 2.3 既有 `SaveStatus`、离开对话框与损坏解锁动作契约（最小 UI 增量）

- **复用既有按钮，隐藏假死操作**：
  - `failed`（含 `permission_denied` / 暂时性写入错误）：`重试保存` + `放弃并重载`；
  - `conflict`（`version_conflict` / `operation_conflict` / `workspace_changed` / `map_deleted`）：**不显示无效的 `重试保存`**，清晰说明冲突原因，保留 `放弃并重载`（或 `放弃并返回`）与离开框的 `保留并取消离开`；
  - `readonly`（本地图片缺失降级）：清晰展示缺失资源与 `重新读取`，不误报保存死锁；
  - `recovery_required`：
    - 在可写会话下打开或保存遇锁时，客户端自动先静默触发一次 `recoverMap('safe')`（无损回退或补齐收尾，成功直接恢复正常，0 额外点击）；
    - **仅当自动恢复返回 `manual_unlock_required`**（如 `active.json` 损坏）时，在既有错误提示区 / `SaveStatus` 弹层以及 `MapLibrary` 对应 `recovery_required` 诊断行中展示单个兜底按钮 `解除异常锁定（保留当前磁盘内容）`（确认后调 `recoverMap('force_unlock')` 并重载）。
