# Data Model: 导图高速无感保存与异常可恢复保障

**Feature**: `016-fast-resilient-save` | **Date**: 2026-12-01

本特性不修改磁盘正式存储格式（`map.json`、`layout.json`、`notes/*.md`、`assets/*.image.json`、`library.json` 保持完全兼容），重点定义进程内缓存结构、客户端保存健康状态机、冲突净差异合并模型以及异常恢复结果模型。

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
- **主动淘汰时机**：`purge`、`rename`、`cleanupCreate`、`cleanupOrphanAssets`、`recoverMap` 或任意写冲突/错误时立即失效。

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

### 2.1 状态枚举与可操作性矩阵

| 状态 (`status`) | 触发条件 | `save(retry)` 行为 | 界面主处理方案 | 允许同图浏览 |
| --- | --- | --- | --- | --- |
| `clean` | 本地与已保存基线完全一致 | 无操作 | 正常“已保存” | 是 |
| `dirty` | 有待落盘净差异或输入草稿 | 发起后台保存 | 自动保存 / “保存修改” | 是 |
| `saving` | 存在在途保存请求 | 复用在途 Promise | 顶栏短暂转圈，不阻断图内点击 | 是 |
| `failed` | 暂时性失败、只读会话（`permission_denied`）、回执不明或已回退 | `retry=true` 时真实重发（不再卡死） | **重试保存**、复制本地内容、放弃并重载 | 是（不反复弹窗） |
| `conflict` | 版本冲突、操作冲突、工作区变化或导图已删（按 `errorCode` 细分） | 不静默覆盖；由显式动作解除 | 若为 `version_conflict`/`operation_conflict`：**应用我的修改到最新版**、复制本地内容、放弃并重载；若为 `workspace_changed`/`map_deleted`：复制本地内容、放弃并返回 | 是（不反复弹窗） |
| `recovery_required` | 磁盘存在未完结保存锁定 `.transactions/active.json` | 引导先恢复 | **安全恢复导图**（必要时二次确认解除锁定）、复制本地内容 | 是（若已有工作副本） |
| `readonly` | 磁盘图片资源缺失导致降级只读 | 禁止写入 | 说明缺失资源、提供“重新读取” | 是 |

### 2.2 关键状态迁移规则

```text
clean ──(编辑/拖拽)──▶ dirty ──(自动/手动保存)──▶ saving
saving ──(成功且无新差异)──▶ clean
saving ──(成功但期间有新编辑)──▶ saving (续跑下一净差异)
saving ──(暂时错误/只读会话/回退)──▶ failed ──(点击“重试保存”)──▶ saving
saving ──(version_conflict/operation_conflict)──▶ conflict
  ├──(点击“应用我的修改到最新版”)──▶ rebase onto latest ──▶ saving
  └──(点击“放弃并重载”)──▶ clean
saving / read / discardLatest ──(recovery_required)──▶ recovery_required
  └──(点击“安全恢复导图”成功)──▶ clean（无本地草稿）或 dirty（保留本地草稿供继续保存）
任意异常态 ──(点击“放弃并重载”且磁盘可读)──▶ clean（强制清空 pending/draft/error）
```

### 2.3 本地未保存净差异（Rebase Delta）模型

当用户在 `conflict` 状态下显式点击“应用我的修改到最新版”时，系统从 `(baseline, working, draft)` 提取本次目标净差异并校验：

- **节点详情净差异列表**：
  - 仅包含 `working`（合并已校验 `draft`）与 `baseline` 相比 `title`、`summary` 或 `notes[nodeId]` 实际发生变化的 `nodeId` 集合，连同 `pool` 中被引用的未落盘图片。
  - **校验规则**：每个目标 `nodeId` 必须仍存在于最新磁盘 `latest.map.nodes` 中；若任一目标节点已被外部删除，拒绝盲目应用，保持 `conflict` 状态并提示用户先复制本地文本备份后放弃重载。
- **视图布局净差异列表**：
  - 仅包含 `this.touched` 集合内的 `viewId`。
  - **合并规则**：若目标 `viewId` 仍存在于 `latest.map.views`，基于 `latest` 该视图最新的 `occurrences` 与 `groups` 构造合并布局：对于仍在视图中的节点，仅覆写用户在本次会话中相对 `baseline`/`origin` 实际改动过位置或手动标记的节点坐标（以及明确切换过的 `mode`），新增的外部节点保留其默认/磁盘布局，已删除的外部节点自动剔除。若目标 `viewId` 已被外部删除，则跳过或提示用户。

---

## 3. 异常恢复结果模型（`RecoverMapResult`）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `outcome` | `'already_clean' \| 'rolled_back' \| 'finalized' \| 'unlocked' \| 'manual_unlock_required'` | 恢复执行结论 |
| `message` | `string` | 面向用户的中文简明说明 |
| `snapshot` | `MapSnapshot \| undefined` | 恢复成功后返回的最新可读快照（`omitResources: true`） |
| `affectedPaths` | `string[] \| undefined` | 当 `outcome === 'manual_unlock_required'` 时列出的涉及相对路径 |
| `canForceUnlock` | `boolean \| undefined` | 是否允许用户二次确认执行受控解除锁定（不删除正式内容文件） |
| `purgePending` | `boolean \| undefined` | 若导图存在未完成的永久删除清单 `.transactions/purge.json`，提示在回收站继续删除 |

### 恢复判定规则

1. **标准事务锁（`Transactions` 格式）**：
   - 优先调用 `Transactions.recover()`：
     - `state === 'prepared'` 且文件前后镜像匹配 → 自动回退并删除 `active.json` → `outcome: 'rolled_back'`；
     - `state === 'committed'` 且文件终态匹配 → 补写回执并删除 `active.json` → `outcome: 'finalized'`；
     - 外部修改导致校验不匹配或 `active.json` JSON 损坏 → 不修改任何正式文件，返回 `outcome: 'manual_unlock_required'`、`affectedPaths`、`canForceUnlock: true`。
2. **孤立的 `purge` 或 `create-cleanup` 锁**：
   - 因 `recoverMap` 运行在 `serializeMap(wsKey + '\0' + mapId)` 串行锁内，可确定当前进程无在途删除/清理任务；安全删除陈旧 `active.json`：
     - 若存在 `.transactions/purge.json` → 返回 `outcome: 'unlocked', purgePending: true`；
     - 否则尝试读取快照 → 返回 `outcome: 'unlocked', snapshot`。
3. **强制受控解锁（`mode: 'force_unlock'`）**：
   - 仅删除 `.transactions/active.json`（使用 `txPort.remove(active, version)`），绝不删除或修改 `map.json`、`layout.json`、`notes/*.md` 或 `assets/*`；
   - 随后尝试读取快照（允许图片资源降级只读），返回 `outcome: 'unlocked', snapshot`（若 `map.json` 本身损坏则返回可读诊断信息，不再报锁死错误）。
