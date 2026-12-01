# Quickstart Validation Guide: 导图高速无感保存与异常可恢复保障

**Feature**: `016-fast-resilient-save` | **Date**: 2026-12-01

本指南用于验证本特性的性能目标、无阻塞交互、自动恢复与异常解死锁闭环，以及既有安全契约不退化。详细接口与状态定义见 [data-model.md](data-model.md) 与 [save-and-recovery.md](contracts/save-and-recovery.md)。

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
   - 模拟 40~60 节点导图执行 `commitEdit`（布局拖拽 / 纯正文更新）：核对 `ctx.fs.writeText` 调用次数为 **1 次**（不再写 `.transactions/active.json` 与 `<opId>/result.json`），热缓存复用跳过未改动节点的全量 `readBytes`，连续 50 次操作耗时平稳无目录堆积。
   - 拖拽后台保存尚未结束时立刻撤销（Undo），最终落盘位置与撤销后状态一致。
   - 同进程回包丢失场景下，单文件快速路径通过进程内回执表仍可被 `editStatus` 正确识别为 `committed`；跨冲突请求仍抛 `operation_conflict`。
2. **多文件完整事务不降级**：
   - 同时修改标题 + 正文 + 新增本地图片中途写入失败时，仍完整触发 `Transactions` 回滚，不遗留半成品或孤儿图片。
3. **条件刷新（`ifNoneMatch`）**：
   - 自身保存完成后触发带 `ifNoneMatch` 的 `read`，服务端返回 `notModified: true`，不触发全图文件重读；外部直接修改磁盘 `.md` 文件后再次 `read`，服务端准确返回最新完整快照。
4. **自动无损恢复与损坏锁定兜底解锁（`recoverMap`）**：
   - 注入 `prepared` 未完结锁 → `recoverMap('safe')` 自动回退并返回 `rolled_back` + 可读快照；
   - 注入 `committed` 未清理锁 → `recoverMap('safe')` 补齐收尾并返回 `finalized` + 可读快照；
   - 注入孤立 `purge` 锁 → `recoverMap('safe')` 自动清锁；回收站带合法未完结锁导图直接调用 `purgeMap` 自动解锁并完成永久删除；
   - 注入损坏的 `active.json` 或外部叠加改动的锁 → `recoverMap('safe')` 返回 `manual_unlock_required` 且零修改正式文件；确认调用 `recoverMap('force_unlock')` 返回 `unlocked` + 可读快照，导图恢复正常读写。
5. **客户端状态机与零死锁逃生**：
   - 同图内点击节点/关闭详情/点“完成”在保存进行中或保存失败态均立即响应且零重复弹窗；
   - `conflict` 态隐藏假死“重试保存”按钮，残余 `pending` 下 `discardLatest()` 必能恢复为 `clean` 并允许继续保存；
   - `readonly`（缺失图片）清晰显示“重新读取”且不误报保存死锁；
   - 标题为空点击“完成”直接弹出禁止空命名提示并停留在编辑态。

---

## 2. 人工真机验收场景（DSH 桌面侧栏）

> 构建与打包产物仅代表可安装，不等同于真机体验验收通过；以下场景需在 DSH 桌面端实际操作核对。

1. **大导图拖拽与编辑无感体验**：
   - 打开一张 30~60 节点（含子图和图片）的导图，连续拖动 5 个节点位置并立刻点击其他节点/点空白取消选中。
   - **预期**：每次点击 0 停顿立即响应；顶部保存图标瞬时完成回归“已保存”，无二次重载闪烁、无卡片尺寸跳动。
2. **编辑后立即点“完成”并切换节点**：
   - 打开节点详情点击“编辑”，修改正文与公式后立刻点击“完成”并点另一个节点。
   - **预期**：立刻退出编辑态并切到新节点，后台静默完成保存；刷新侧栏或重开导图，修改全部保留。
3. **版本冲突无弹窗死循环、逃生必可用**：
   - 在侧栏修改节点 A，同时通过外部编辑器或 AI 修改同一导图导致冲突。
   - **预期**：图内点击不再反复弹阻断框；打开顶部保存状态面板可见清晰冲突提示且不再有假死“重试保存”；可自由保留当前画面在既有详情区复制所需文本，点击“放弃并重载”必成功载入最新版并恢复正常保存。
4. **中断锁死自动自救 + 损坏锁一键解开（不废图）**：
   - 分别在 `.transactions/` 下放置合法未完结 `active.json` 和损坏内容 `active.json` 后打开导图。
   - **预期**：合法未完结锁自动无损恢复直接打开（无需手动点任何新按钮）；损坏锁在错误区显示单个“解除异常锁定（保留当前磁盘内容）”按钮，确认后导图恢复正常读写，无需手动删文件。
5. **标题为空保护**：
   - 编辑态清空节点标题并点击“完成”，预期直接弹出明确提示禁止空命名并停留在编辑态等待补填标题。
