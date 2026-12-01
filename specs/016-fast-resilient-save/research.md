# Research: 导图高速无感保存与异常可恢复保障

**Feature**: `016-fast-resilient-save` | **Date**: 2026-12-01

## 1. 现状性能瓶颈根因调研

对 `src/server/edit-service.ts`、`src/server/map-files.ts`、`src/server/transaction.ts`、`src/server/tools/storage.ts`、`src/client/edit-session.ts`、`src/client/AtlasPane.tsx`、`src/client/host-adapter.ts` 以及本地宿主包 `@deepseek-ai/dsh-fs-local` 的代码级剖析确认，当前保存慢由 4 个叠加因素导致：

1. **单次 `commitEdit` 执行 5 遍全图 `readSnapshot`（= 10 遍全文件串行扫描）**：
   - `commitEdit` 先后 5 次调用 `readSnapshot`：初始基线、内存叠加层候选校验（`overlayFiles` 未命中文件回退读盘且将 `verify` 擦除为 `undefined`）、事务加锁后 `verify`、写入后 `finalize`、提交后返回 `saved`。
   - `readSnapshot` 内部使用全串行 `for...await` 读取全图所有 `.md` 笔记和图片字节，且在结尾把所有非图片文件整份再读一遍并重算 `SHA-256`。
   - `createHostFiles.boundary()` 中的 `targets` Map 只写不读，导致每次 `port.read()` 前后各串行执行 4~5 次 `ctx.fs.resolve`（Windows 下对应 `realpath.native`），单次文件读取消耗 ~10 次 `realpath.native` + 3 次 `stat` + 1 次流式读。
2. **Windows 下 `dsh-fs-local.writeText` 每次写盘均执行硬件 `fsync` 与 `ReplaceFileW`**：
   - `Transactions.commit` 即使只改 1 个 `layout.json`，也会串行执行 4~5 次 `ctx.fs.writeText`（`active.json` prepared → 目标文件 → `active.json` committed → `<opId>/result.json`）+ 1 次 `deleteFile`，并永久遗留大量 `.transactions/<uuid>/` 目录。
3. **文件监听自触发重载风暴**：
   - `watchPaths` 同时监听地图根目录、`notes/` 与 `.transactions/`；自身保存写入在 80ms 防抖后触发 `doc.load()`，在 `serializeMap` 上排队执行第 6（甚至第 7）遍完整 `readSnapshot`，并在连续拖拽时插队阻挡后续保存。
4. **客户端同步阻塞与无效重测**：
   - `AtlasPane.tsx` 把所有图内点击（选节点、取消选中、关详情、点“完成”、按 `Esc`）全部包进 `doc.guard()` → `await active.flush()`，强制用户死等整个保存链路结束。
   - 纯拖拽导致 `snapshot.fingerprint` 变化后，`useViewportLayout` 重建 `ResizeObserver` 并重测全图隐藏节点高度，`AtlasPane` 重跑详情面板双帧 `rAF`。

## 2. 现状“导图废掉 / 无法恢复”死锁根因调研

1. **`Transactions.recover()` 仅在 `commit()` 自身 `catch` 中调用，中断残留锁永久无解**：一旦进程崩溃或回退失败残留 `.transactions/active.json`，`readSnapshot`、`listMapHeaders`、`commitEdit`、`editStatus`、`purgeMap` 全部拒绝并返回 `recovery_required`，导图陷入永久死锁。
2. **冲突与待恢复态下“重试保存”是空操作**：`EditSession` 将 `conflict`、`recovery_required`、`readonly` 全部归为 `paused(status)`，`save(true)` 首行直接 `return`，弹窗和顶栏里的“重试保存”按钮点击后毫无反应。
3. **`discardLatest()` 在 `pending` 查回执报错时拒绝放弃**：若 `editStatus` 抛出非 `version_conflict` 错误（如 `recovery_required` 或 `operation_conflict`），用户连“放弃本地修改并重载”都无法执行。
4. **异常态下图内点击死循环弹窗**：每次点击画布或关闭面板都触发 `doc.guard()`，不断弹出同一“修改尚未保存”模态框。

---

## 3. 关键技术决策

### 决策 1：服务端快照读取与校验优化（请求级目录缓存 + 有界并发 + 轻量版本复核 + 服务端已验快照缓存）

- **Decision**:
  1. `createHostFiles` 对单次请求内的固定锚点目录（`workspaceRoot`、`DATA_ROOT`、`mapDir`、`assetsDir`）做 Promise 级缓存，避免每次读写重复解析 3~4 层祖先目录。
  2. `readSnapshot` 采用有界并发（并发度 8）读取笔记与资源，复核阶段在 `port.verify` 存在时对全部文件改用并发轻量 `stat` 校验（核对 `version` 与 `identity`），自定义无 `verify` 测试替身自动回退完整复读。
  3. 维护进程内有界 LRU 已验快照缓存（`MAX_SNAPSHOT_CACHE = 16`，仅存 `omitResources: true` 轻量快照与文件 `identity` 表）；在 `commitEdit` 与带 `ifNoneMatch` 的 `read` 中，若缓存命中且全部文件经并发 `port.verify`（`stat`）与锁文件缺席检查完全一致，直接复用内存快照，零磁盘正文读取与零重复 `SHA-256`。
  4. `commitEdit` 彻底移除中间 4 遍冗余 `readSnapshot`：候选校验在内存基于 `snapshot` 完成，写入后直接用实际写入文件的 `(version, digest)` 增量更新 `files` 并计算 `committedFingerprint` 返回新快照。
- **Rationale**: 在完全不降低并发冲突检测与路径越界防护的前提下（DSH `FsVersion` 编码 `dev:ino:size:mtimeNs:ctimeNs`，任何磁盘改动必致 `version` 变更），将 40~60 节点导图的单次保存读盘量从 ~420 次串行全文件流读降至 ~1 次并发 `stat` 批核对，耗时从秒级降至几十毫秒级。
- **Alternatives considered**:
  - *仅靠 mtime 跳过 `stat` 校验*：拒绝，会漏检外部并发修改，违反宪章 III。
  - *完全取消 `readSnapshot` 复核*：拒绝，多文件读取期间可能出现混合版本，改用并发 `port.verify` 可兼顾原子读集一致性与低耗时。

### 决策 2：单文件轻量条件写与多文件完整事务分层

- **Decision**:
  - **单文件快速路径**：当 `commitEdit` 仅产生 1 个非图片资产文件变更（如纯 `layout.json` 拖拽/排版，或仅改既有 `notes/<id>.md` 且不改 `map.json`、不新增/删除文件）时，检查 `.transactions/active.json` 与 `.transactions/purge.json` 缺席后，直接执行单次 DSH 原生原子条件写（`replaceIfVersion` / `createIfAbsent`），再并发 `port.verify` 核对其他文件未并发变更、增量计算新指纹并写入**进程内有界内存回执表**（LRU 256，支持 `editStatus` 与重试幂等重放），不创建 `.transactions/active.json` 与 `.transactions/<opId>/result.json`。
  - **多文件完整事务路径**：凡涉及 ≥2 个文件变动、新增图片资产（`assets/*.image.json`）、新建或删除笔记文件、或旧格式迁移，继续走完整 `Transactions.commit()`，保留完整的磁盘前后镜像回滚、重启恢复与磁盘回执能力；同时去掉 `commitEdit` 与 `tx.commit` 之间的重复 `tx.replay()` 调用，并将事务内 `verify` / `finalize` 改为基于内存增量 + 并发 `port.verify`（不再整图重读）。
- **Rationale**: DSH 原生 `writeText` 底层已是 staging + `fsync` + `ReplaceFileW`/`link` 单文件原子写入，单文件改动叠写 3 次 `active.json` + 1 次 `result.json` 既无法提供更高的单文件原子性，又会带来 4~5 倍硬件 `fsync` 延迟和无限堆积的 `.transactions/<uuid>/` 垃圾目录。
- **Alternatives considered**:
  - *所有编辑一律取消事务*：拒绝，违反宪章 III“多文件变更必须具备完整校验、提交和失败恢复能力”。
  - *单文件也继续落盘 `result.json`*：拒绝，高频拖拽仍会产生 2 倍 `fsync` 与无限目录堆积；内存回执足以覆盖同进程回包丢失场景。

### 决策 3：消除自身保存回声的精确机制（`ifNoneMatch` 轻量条件读取 + 移除 `.transactions` 监听）

- **Decision**:
  1. `watchPaths()` 移除 `${base}/.transactions` 目录监听，只监听地图目录与内容/资源子目录，避免内部事务锁文件变动反复唤醒客户端。
  2. `op: 'read'` 新增可选参数 `ifNoneMatch?: string`：由 `host.watch` 触发的自动刷新携带当前已知 `baseline.fingerprint`；服务端经并发 `stat` 核对指纹未变化时直接返回 `{ notModified: true, fingerprint }`，客户端零状态变更、零 `setLoading` 闪烁；若确实有外部 AI 或编辑器改动，立即返回完整新快照。
- **Rationale**: 相比基于时间窗口的启发式屏蔽，`ifNoneMatch` 既彻底消除自身保存导致的整图重读和画面闪烁，又保证 100% 不漏检紧随其后的真实外部更新。
- **Alternatives considered**:
  - *保存后静默屏蔽 watcher 300ms*：拒绝，若外部 AI 在窗口内落盘可能漏刷。

### 决策 4：同图非阻塞交互与跨图离开保护分层

- **Decision**:
  1. 将 `AtlasPane` 中的拦截点明确分为两层：
     - **同图内轻量交互（非阻塞）**：点击节点、打开/关闭详情、双击进入子图、点击关联胶囊、点空白取消选中、点“完成”退出编辑态、按 `Esc`、面包屑/搜索同图跳转。若当前存在合法草稿，先同步 `finishInput()` 入 `working` 并触发后台 `save()`，立即执行 UI 动作，不 `await flush()`；若标题为空点“完成”，直接弹出明确提示禁止空命名并停留在编辑态（不新增多余按钮）。
     - **跨图/强一致性动作（保留 `doc.guard`）**：返回全部导图、切换其他导图、关闭页签、导出离线 HTML（导出前先 `flush()` 保证导出反映最新编辑）。
  2. 在 `useViewportLayout` 中将节点高度测量的依赖从 `snapshot?.fingerprint` 收敛为结构与节点文本签名（纯坐标变动不触发 `measureNodes`）；在 `AtlasPane` 中将详情抽屉动效依赖移除 `snapshot?.fingerprint`。
- **Rationale**: 恢复 `0.3.12` 式的流畅操作手感，且由于 `EditSession.working` 始终是同图渲染的单一内存事实来源，切换节点后内容与位置均保持最新、30 步撤销/重做照常生效。

### 决策 5：最小化异常恢复闭环（复用既有按钮 + 自动无损恢复优先 + 损坏单点兜底解锁）

- **Decision**:
  1. **不引入复杂三方合并引擎与重复复制按钮**：
     - 严格复用既有 `SaveStatus` 弹层与离开对话框按钮，仅按 `(status, errorCode)` 隐藏无效按钮并修复逻辑：
       - 暂时性失败 / 只读切回可写：`重试保存`（真实重发）+ `放弃并重载`；
       - 外部版本冲突 / 工作区变化 / 导图已删：隐藏无效的 `重试保存`，保留清晰原因、`放弃并重载`（或 `放弃并返回`）与 `保留并取消离开`（用户随时可用既有详情区“复制内容”或选字复制）；
       - 资源缺失只读降级：明确展示缺失资源与 `重新读取`，不误报保存死锁。
     - 加固 `discardLatest()`：用户显式放弃时，对 `pending` 的回执探测失败不再阻断，强制清空本地 `pending`/`draft`/错误态并重载磁盘快照。
  2. **自动无损恢复优先 + 极端损坏单点兜底解锁（`op: 'recoverMap'`）**：
     - `op: 'read'` 保持严格只读（绝不在只读会话或只读调用中写盘）；
     - 新增受控写入 RPC `op: 'recoverMap'`（`mode: 'safe' | 'force_unlock'`，排入 `serializeMap(wsKey + '\0' + mapId)` 串行锁）：
       - `safe` 模式：在可写会话下，由客户端遇 `recovery_required` 时（以及服务端 `purgeMap` 遇锁时）**自动静默触发一次**；若 `.transactions/active.json` 为合法 `prepared`/`committed` 事务日志则自动调用 `Transactions.recover()` 完成无损回退或收尾，若为陈旧孤立 `purge`/`create-cleanup` 锁则自动清理，导图直接复活无需用户点按钮；
       - `force_unlock` 模式：**仅当 `safe` 返回 `manual_unlock_required`**（如 `active.json` JSON 损坏或磁盘文件已被外部二次改动导致无法自动回退）时，才在既有错误提示区 / `SaveStatus` / `MapLibrary` 诊断项中显示单个确认按钮“解除异常锁定（保留当前磁盘内容）”，只删除 `.transactions/active.json`、绝不触碰任何正式导图文件。
- **Rationale**: 在保持宪章 III 全部数据安全底线的同时，避免堆砌新 UI 与高风险合并逻辑，将 99% 的中断锁无感自愈，同时保证极端损坏场景也永不废图。
- **Alternatives considered**:
  - *新增客户端三方合并引擎 `applyOntoLatest()` 与“复制本地内容”按钮*：已主动裁剪——详情区已有“复制内容”，且前端三方合并涉及图片、图表与布局多维边界，复杂度高且易引入新 bug。
  - *在全插件 5 处铺设两段式手动“安全恢复导图”UI*：已主动裁剪——常规中断锁改为服务端自动无损恢复，用户侧仅在极端损坏时见到 1 个兜底解锁按钮。
