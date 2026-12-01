# Contracts: 高速保存、条件刷新与异常恢复契约

**Feature**: `016-fast-resilient-save` | **Date**: 2026-12-01

本契约基于现有 `MapService`（`src/server/map-service.ts`）与 `HostAdapter`（`src/client/host-adapter.ts`）进行向后兼容扩展，不改动既有 6 个 AI 导图工具与磁盘正式存储格式。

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
> 客户端 `HostAdapter.readIfChanged`（供 `host.watch` 回调使用）识别 `notModified: true` 后直接静默跳过状态更新与 `setLoading`，不触发整图重绘；常规 `host.read()` 不传 `ifNoneMatch`，保持既有签名兼容。

---

### 1.2 `op: 'commitEdit'` 分层提交流程契约

**Request / Response**：保持既有 `commitEditSchema` 与返回字段 `{ operationId, committedFingerprint, noChange, snapshot }` 完全不变。

**服务端执行分级规则**：
1. 校验请求体大小、工作区边界、会话可写策略及回收站状态；
2. 查重放：依次检查 `.transactions/active.json`（存在抛 `recovery_required`）、磁盘 `.transactions/<operationId>/result.json` 与进程内 `MemoryReceiptEntry`；
3. 读取/验证基线快照：优先命中 `VerifiedSnapshotEntry` 缓存并执行并发 `port.verify`（核对全部文件 `version` + `identity` + 锁文件缺席）；未命中则执行并发优化版 `readSnapshot`；核对 `snapshot.fingerprint === req.expectedFingerprint`；
4. 在内存中构建变更集合 `files` 与候选校验（不再触发第二次全图 `readSnapshot`）；
5. **写入分级**：
   - **单文件快速路径**（`mutations.length === 1` 且目标非 `assets/*.image.json` 且不改变文件存在性之外的跨文件结构，即纯 `layout.json` 更新/首次创建，或仅更新既有 `notes/<id>.md`）：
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

### 1.3 新增 `op: 'recoverMap'`（用户触发安全恢复与受控解锁）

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
- **允许**对回收站中的导图执行恢复（不因 `deletedMapIds` 拒绝），以解除“回收站永久删除被 `recovery_required` 锁死”的闭环故障（已 `purgedMapIds` 仍拒绝）。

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

**错误码**：
- `permission_denied`：当前会话为只读，无法执行恢复写入；
- `workspace_changed` / `session_unavailable` / `map_deleted`（仅已彻底清理） / `storage_failure`。

---

### 1.4 `op: 'editStatus'` 兼容内存回执

- 先检查 `.transactions/active.json`（存在抛 `recovery_required`）；
- 先查磁盘 `.transactions/<operationId>/result.json`，未命中再查进程内 `MemoryReceiptEntry`；
- 命中且 `requestDigest` 一致、且当前磁盘指纹等于 `committedFingerprint` 时返回 `state: 'committed'`；`requestDigest` 不一致抛 `operation_conflict`；磁盘已有后续版本抛 `version_conflict`。

---

## 2. 客户端 `HostAdapter` 与 UI 交互契约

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
| 点击详情底部“完成”按钮 | 退出编辑态 | 若标题有效：同步 `finishInput()` + 后台 `save()` + 立即切回阅读态；若标题为空：保持编辑态并聚焦/高亮标题错误与“恢复原标题”按钮 |
| 点击“← 全部导图”、切换其他导图、关闭侧栏页签 | 跨图离开 | 经过 `doc.guard()`：仅在存在未保存内容或未解决保存异常时先尝试 `flush()`，失败或冲突则弹出带可执行方案的处理对话框 |
| 点击导出离线 HTML | 依赖落盘版本 | 若有未落盘修改先尝试 `flush()`，失败时提示并拒绝导出不完整/过期草稿 |

### 2.3 `SaveStatus` 弹层与离开对话框动作契约

- **绝不展示点击无效的按钮**；按钮集合由 `(status, errorCode)` 决定：
  - `failed`（含 `permission_denied` / 暂时性写入错误）：`重试保存` +（有详情改动时）`复制本地内容` + `放弃并重载`；
  - `conflict`（`version_conflict` / `operation_conflict`）：`应用我的修改到最新版` +（有详情改动时）`复制本地内容` + `放弃并重载`；
  - `conflict`（`workspace_changed` / `map_deleted`）：（有详情改动时）`复制本地内容` + `放弃并返回`；
  - `recovery_required`：`安全恢复导图`（若返回 `manual_unlock_required`，展示受影响文件并切换为二次确认按钮 `保留当前磁盘内容并解除锁定`）+（有详情改动时）`复制本地内容`；
  - `readonly`（资源缺失降级）：展示原因与 `重新读取`。
- **MapLibrary 异常诊断列表**：
  - 对 `code === 'recovery_required'` 的诊断项直接展示行内 `安全恢复` 按钮（含二次确认解锁流），恢复成功后自动刷新列表使导图恢复可见。
- **MapLibrary 回收站永久删除**：
  - 当单图或多选 `purge` 报 `recovery_required` 时，在错误条中提供快捷入口“先安全恢复锁定项”或自动引导解锁后重试删除。
