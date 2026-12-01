# Data Model: 导图高速无感保存与异常可恢复保障

**Feature**: `016-fast-resilient-save` | **Date**: 2026-12-01

本特性不修改磁盘正式存储格式（`map.json`、`layout.json`、`notes/*.md`、`assets/*.image.json`、`library.json` 保持完全兼容），重点定义服务端进程内缓存结构、客户端精简保存健康状态机以及中断恢复结果模型。

---

## 1. 服务端进程内缓存模型

### 1.1 VerifiedSnapshotEntry（服务端已验快照缓存项）

用于消除重复全图读取，严格受 `serializeMap(wsKey + '\0' + mapId)` 串行保护，仅缓存轻量快照（`omitResources: true`，不含图片 base64 载荷）。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `key` | `string` | `${workspaceComparisonKey(workspaceRoot)}\0${mapId}` |
| `snapshot` | `MapSnapshot` | 最近一次通过完整校验的只读快照（`resources` 为空对象） |
| `identities` | `Map<string, string>` | 每个已读文件路径对应的真实 `targetKey` 身份 |
| `layoutAbsent` | `boolean` | 该快照下 `layout.json` 是否不存在（复核时需确认仍不存在） |

- **容量上限**：LRU 上限 `16` 张导图。
- **有效性校验规则**：复用前必须并发执行全部 `snapshot.files` 的 `port.verify(path, mapId, isAsset)`（确认 `version` 与 `identity` 逐一相等），并确认 `.transactions/active.json`、`.transactions/purge.json` 仍不存在（若 `layoutAbsent` 为真还需确认 `layout.json` 仍不存在）。任一项不匹配立即失效并回退完整 `readSnapshot`。
- **主动淘汰时机**：`purge`、`rename`、`cleanupCreate`、`cleanupOrphanAssets`、`migrateLegacy`、`recoverMap` 或任意写冲突/错误时立即失效。

### 1.2 MemoryReceiptEntry（单文件快速路径进程内回执）

用于单文件轻量条件写（如纯 `layout.json` 拖拽或纯既有 `.md` 正文编辑）在不写盘 `.transactions/<opId>/result.json` 的前提下，仍支持同进程 `editStatus` 与重试幂等重放。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `key` | `string` | `${workspaceComparisonKey(workspaceRoot)}\0${mapId}\0${operationId}` |
| `requestDigest` | `string` | 规范化请求体的 SHA-256 十六进制串 |
| `committedFingerprint` | `string` | 提交完成后的全图内容指纹 |
| `createdAt` | `number` | 写入时间戳（用于 LRU 淘汰） |

- **容量上限**：全局 LRU 上限 `256` 条；`purge` 时按 `(workspaceKey, mapId)` 清理。
- **查询优先级**：`editStatus` 与 `commitEdit` 重放检查先查磁盘 `.transactions/active.json`（存在则一律返回 `recovery_required`），再查磁盘 `.transactions/<opId>/result.json`，未命中再查 `MemoryReceiptEntry`；若 `requestDigest` 不一致一律抛 `operation_conflict`。

---

## 2. 客户端编辑与保存状态机（`EditSession`）

### 2.1 状态枚举与最小有效既有动作矩阵

| 状态 (`status`) | 细分 `errorCode` | `save(retry)` 行为 | 界面呈现的既有有效动作 | 允许同图浏览 |
| --- | --- | --- | --- | --- |
| `clean` | `''` | 无操作 | “已保存” | 是 |
| `dirty` | `''` | 发起后台保存 | 自动保存 / “保存修改” | 是 |
| `saving` | `''` | 复用在途 Promise | 顶栏短暂转圈，不阻断图内点击 | 是 |
| `failed` | `storage_failure` / `permission_denied` / `session_unavailable` / `failed_rolled_back` 等 | `retry=true` 时真实重发（不再卡死） | **重试保存**、**放弃并重载** | 是（不反复弹窗） |
| `conflict` | `version_conflict` / `operation_conflict` / `workspace_changed` / `map_deleted` | 不静默覆盖（隐藏“重试保存”） | **放弃并重载**（或导图已删/工作区变化时“放弃并返回”）；离开弹窗保留“保留并取消离开” | 是（不反复弹窗） |
| `recovery_required` | `recovery_required` | 可写会话自动先跑一次 `recoverMap('safe')`；仅在返回 `manual_unlock_required` 时停留此态 | 损坏锁定兜底：**解除异常锁定（保留当前磁盘内容）**；只读会话仅提示切回可写会话 | 是（若已有工作副本） |
| `readonly` | `resource_unavailable` | 禁止写入 | 说明缺失图片资源、提供**重新读取** | 是 |

### 2.2 关键状态迁移规则

```text
clean ──(编辑/拖拽)──▶ dirty ──(自动/手动保存)──▶ saving
saving ──(成功且无新差异)──▶ clean
saving ──(成功但期间有新编辑)──▶ saving (续跑下一净差异)
saving ──(暂时错误/只读会话/回退)──▶ failed ──(点击“重试保存”)──▶ saving
saving ──(version_conflict/operation_conflict/workspace_changed/map_deleted)──▶ conflict
  └──(点击“放弃并重载”)──▶ clean
read / saving ──(recovery_required)──▶ 自动尝试 recoverMap('safe')
  ├──(成功 rolled_back / finalized / unlocked)──▶ clean 或继续 saving
  └──(manual_unlock_required / 只读会话)──▶ recovery_required ──(确认“解除异常锁定”)──▶ clean
任意异常态 ──(点击“放弃并重载”且磁盘可读)──▶ clean（强制清空 pending/draft/error）
```

---

## 3. 异常恢复结果模型（`RecoverMapResult`）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `outcome` | `'already_clean' \| 'rolled_back' \| 'finalized' \| 'unlocked' \| 'manual_unlock_required'` | 恢复执行结论 |
| `message` | `string` | 面向用户的中文简明说明 |
| `snapshot` | `MapSnapshot \| undefined` | 恢复成功后返回的最新可读快照（`omitResources: true`） |
| `affectedPaths` | `string[] \| undefined` | 当 `outcome === 'manual_unlock_required'` 时列出的涉及相对路径 |
| `canForceUnlock` | `boolean \| undefined` | 是否允许用户确认执行受控解除锁定（不删除正式内容文件） |
| `purgePending` | `boolean \| undefined` | 若导图存在未完成的永久删除清单 `.transactions/purge.json`，提示在回收站继续删除 |

### 恢复判定规则

1. **自动无损恢复（`mode: 'safe'`）**：
   - 检查 `.transactions/active.json`：
     - 缺席 → 返回 `already_clean` + 最新 `snapshot`；
     - 合法 `Transactions` 日志 → 调用 `Transactions.recover()`：`prepared` 自动回退返回 `rolled_back`，`committed` 自动补写回执清锁返回 `finalized`；
     - 孤立的 `kind: 'purge'` / `'create-cleanup'` 锁 → 因位于 `serializeMap` 串行队列内确认无在途任务，直接移除陈旧锁返回 `unlocked`（若存在 `.transactions/purge.json` 则 `purgePending: true`）；
     - 日志 JSON 损坏或外部修改冲突导致无法自动回退 → 绝不修改任何正式文件，返回 `manual_unlock_required`、`affectedPaths`、`canForceUnlock: true`。
2. **损坏锁定兜底解锁（`mode: 'force_unlock'`）**：
   - 仅在用户确认点击“解除异常锁定”后执行；
   - 严格只按版本删除 `.transactions/active.json`（绝不删改 `map.json`、`layout.json`、`notes/*.md` 或 `assets/*`）；
   - 随后以 `allowResourceErrors: true` 尝试读取导图，返回 `outcome: 'unlocked'` 与最新 `snapshot`。
