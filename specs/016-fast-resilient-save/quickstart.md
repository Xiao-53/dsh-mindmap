# Quickstart Validation Guide: 导图高速无感保存与异常可恢复保障

**Feature**: `016-fast-resilient-save` | **Date**: 2026-12-01

本指南用于验证本特性的性能目标、无阻塞交互、异常解决闭环与既有安全契约不退化。详细接口与状态定义见 [data-model.md](data-model.md) 与 [save-and-recovery.md](contracts/save-and-recovery.md)。

---

## 1. 自动化层验证（Layer 1：构建 + 集成与故障注入测试）

### 前置条件
- Node.js >= 24.9.0，仓库依赖已安装。
- Windows PowerShell 下使用 `npm.cmd` 执行脚本。

### 执行命令
```powershell
npm.cmd run verify:layer1
```
（或针对性运行相关测试套件：`node --test tests/integration/atlas-tools-internal.test.ts tests/integration/transaction.test.ts tests/integration/map-files.test.ts tests/integration/dom.test.ts tests/integration/refresh.test.ts`）

### 预期验证点
1. **单文件快速路径与读取去重**：
   - 模拟 40~60 节点导图执行 `commitEdit`（布局拖拽 / 纯正文更新）：核对 `ctx.fs.writeText` 调用次数为 **1 次**（不再写 `.transactions/active.json` 与 `<opId>/result.json`），`readBytes` 不对未改动节点反复全量读取，单次保存耗时显著下降且连续 50 次操作耗时无劣化。
   - 核对同进程回包丢失场景下，单文件快速路径通过进程内回执表仍可被 `editStatus` 正确识别为 `committed`；跨冲突请求仍抛 `operation_conflict`。
2. **多文件完整事务不降级**：
   - 同时修改标题 + 正文 + 新增本地图片中途写入失败时，仍完整触发 `Transactions` 回滚，不遗留半成品或孤儿图片。
3. **条件刷新（`ifNoneMatch`）**：
   - 自身保存完成后立即触发带 `ifNoneMatch` 的 `read`，服务端返回 `notModified: true`，不触发全图文件重读；外部直接修改磁盘 `.md` 文件后再次 `read`，服务端准确返回最新完整快照。
4. **安全恢复与受控解锁（`recoverMap`）**：
   - 注入 `prepared` 未完结锁 → `recoverMap('safe')` 自动回退并返回 `rolled_back` + 可读快照；
   - 注入 `committed` 未清理锁 → `recoverMap('safe')` 补齐收尾并返回 `finalized` + 可读快照；
   - 注入损坏的 `active.json` 或外部叠加改动的锁 → `recoverMap('safe')` 返回 `manual_unlock_required` 且不破坏任何正式文件；再显式调用 `recoverMap('force_unlock')` 返回 `unlocked` + 可读快照，导图可继续保存。
   - 回收站中存在 `active.json` 的导图先调用 `recoverMap` 解锁后，`purgeMap` 正常完成永久删除。
5. **客户端状态机与解困路径**：
   - 同图内点击节点/关闭详情/点“完成”在保存进行中或保存失败态均立即响应且不反复弹出离开拦截框；
   - `conflict` 状态下调用 `applyOntoLatest()` 仅合并本次改动并保留外部对其他节点的更新；若目标节点已被外部删除则拒绝覆盖并保留可复制文本；
   - `failed` / `conflict` / 含残余 `pending` 状态下点击“放弃并重载”始终能成功重置回 `clean` 并允许继续保存。

---

## 2. 人工真机验收场景（DSH 桌面侧栏）

> 构建与打包产物仅代表可安装，不等同于真机体验验收通过；以下场景需在 DSH 桌面端实际操作核对。

1. **大导图拖拽与编辑无感体验**：
   - 打开一张 30~60 节点（含子图和图片）的导图，连续拖动 5 个节点位置并立刻点击其他节点/点空白取消选中。
   - **预期**：每次点击 0 停顿立即响应；顶部保存图标瞬时完成回归“已保存”，无二次重载闪烁、无卡片尺寸跳动。
2. **编辑后立即点“完成”并切换节点**：
   - 打开节点详情点击“编辑”，修改正文与公式后立刻点击“完成”并点另一个节点。
   - **预期**：立刻退出编辑态并切到新节点，后台静默完成保存；刷新侧栏或重开导图，修改全部保留。
3. **版本冲突有解且不丢外部改动**：
   - 在侧栏修改节点 A（保持未保存或模拟冲突），同时通过外部编辑器或 AI 修改同一导图的节点 B。
   - **预期**：不反复弹阻断框；打开顶部保存状态面板可见清晰冲突原因及“应用我的修改到最新版 / 复制本地内容 / 放弃并重载”；选择“应用我的修改到最新版”后，节点 A 保留用户修改、节点 B 保留外部修改，导图恢复正常保存。
4. **中断锁死自救（不废图）**：
   - 在某张导图目录的 `.transactions/` 下人为放置一份损坏或未完结的 `active.json`；打开全部导图列表或该导图。
   - **预期**：界面明确显示“安全恢复导图”按钮（无需手动进文件资源管理器删文件）；按提示完成安全恢复或确认解锁后，导图立即可重新打开、编辑与保存。
5. **标题为空保护**：
   - 编辑态清空节点标题并点击“完成”，预期弹出明确提示禁止空命名并停留在编辑态等待补填标题，不新增多余按钮、不进入死锁。
