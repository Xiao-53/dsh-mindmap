# Quickstart Validation Guide: DSH 0.3.0-rc.2+ 宿主适配

**Feature**: `018-dsh-030-adaptation` | **Workspace**: `C:\Users\Xiao\mypython\learn-dev` (branch `dev`)

本指南记录完成开发后验证 `spec.md` 中 `SC-001` 至 `SC-010` 所需的环境前置、构建检查、自动化测试与真机验收路径。

---

## 1. 前置环境准备

1. **升级本机 Node.js** 至满足 `^24.22.3 || >=26.13.1`：
   ```powershell
   node -v
   ```
   期望输出：`v24.22.3` 或更高 `24.x` / `26.13.1+`。
2. **核验本机 DSH CLI 版本**：
   ```powershell
   & "C:\Users\Xiao\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" --version
   ```
   期望输出：`0.3.0-rc.2`（或 `0.3.x`）。
3. **在 `dev` 工作区安装并同步依赖**：
   ```powershell
   Set-Location C:\Users\Xiao\mypython\learn-dev
   npm.cmd install
   ```

---

## 2. 静态类型、构建与自动化测试验证（SC-004 / SC-005 / SC-007）

```powershell
Set-Location C:\Users\Xiao\mypython\learn-dev
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
```

核对要点：
- `typecheck`：Host 与 Client 两份 `tsconfig` 均在 `@types/react@~19.3` 与 `0.3.0-rc.2` 宿主类型下 0 报错。
- `build`：产出 `lib/index.js`、`lib/typert.js`、`lib/client.js`；确认 `lib/client.js` 未内联 `react`/`react-dom`，且包含 `meta` 样式注册（`atlas.css`、`dark.css`、`katex-math.css`）。
- `test`：全部单元测试与集成契约测试 100% 通过，覆盖：
  - `SC-005` 版本边界矩阵（DSH `0.3.0-rc.2`/`0.3.0`/`0.3.1` 通过，`0.2.2`/`0.3.0-rc.1`/`0.4.0-0`/`0.4.0-rc.1`/`0.4.0` 拒绝；Node `24.22.3`/`26.13.1` 通过，`24.19.0`/`25.0.0`/`26.13.0` 拒绝）；
  - `client-contract.test.ts`：`meta().stylesheets`、外置 `react-dom`、`dsh.client.inject`、`addReferences` 调用；
  - `atlas-tools-internal.test.ts`：`DshAtlasToolError instanceof HarnessError`、JSON 业务字段完整保留、`AbortError` 透传、审批返回后目录/权限变化拦截；
  - `dom.test.ts`：React 19 + jsdom 下的渲染、选区引用追加、主题同步与未保存保护。

---

## 3. 隔离环境两层 E2E 与真机验收（SC-001 ~ SC-003 / SC-006 ~ SC-009）

> 遵循仓库约定：自动化 E2E 仅在用户明确授权由 Agent 执行时运行；否则交付构建产物并列出未验证项由用户手动验收。

### 3.1 第一层构建与启动冒烟
```powershell
npm.cmd run verify:layer1
```

### 3.2 第二层隔离 Web 实例验收（用户授权时）
```powershell
npm.cmd run verify:e2e:serve
# 使用 agent-browser.cmd --session dsh-mindmap-e2e 执行交互、主题、引用、浮层与离线导出核验
# 结束后务必清理：
npm.cmd run verify:e2e:stop
```

### 3.3 关键场景逐项核对清单
1. **生命周期与加载（SC-001）**：首次安装 → 禁用再启用 → 重载/重启 → 卸载再安装，核对仅单一「思维导图」入口、无重复响应、无启动拒绝警告。
2. **既有数据与 6 大核心路径（SC-002 / SC-003）**：加载既有 `dsh-knowledge-maps/`，验证导图库拖拽排序、0.5s 子图下钻/返回、公式与原生图表、Markdown 实时编辑与布局保存、引用插入与回跳、独立离线 HTML 导出，控制台 0 未捕获异常。
3. **对话引用、工具与技能闭环（SC-007）**：
   - 在已有文字/选区/附件的草稿中插入四类引用，验证选区末端插入、保留选中文字、单步撤销、手动发送与点击回跳；
   - 验证校验失败草稿修正重试、两步删除确认（`preview_required` + `previewToken`）与执行中取消透传。
4. **主题、样式隔离与浮层（SC-009）**：
   - 普通模式下切换浅色/深色/跟随系统及侧栏临时切换恢复同步，呼出右键菜单与正文浮动菜单确认样式定位正常；
   - 如在测试配置开启 `__unstable_enable_client_isolation: style`，额外核对导图样式、浮层菜单、`@keyframes` 与 KaTeX 数学字体表现，未实测项或浏览器规范限制如实记录。
5. **Worktree 工作目录切换与权限边界（SC-008）**：
   - 同会话进入/退出工作树，验证未刷新前拒绝越界写入并给出“请刷新切换至当前工作目录”提示；
   - 点击刷新触发未保存保护，确认切换后载入新目录导图库且无旧目录监听干扰；验证历史引用跨目录同 ID 不误定位、只读与远端拒绝。
6. **独立离线 HTML 导出（SC-006）**：
   - 导出含多层子图、公式、原生图表与本地图片的独立 HTML，在断网桌面浏览器打开：2 秒内首屏可交互，全部阅读与亮/暗主题切换正常，控制台 0 异常、0 外部网络请求、无绝对路径/会话 ID/草稿/凭据泄露。

---

## 4. 文档与治理收口核对（SC-010）

- 核对 `AGENTS.md`、`docs/dsh-development.md` 中的目标宿主版本声明已对齐 `>=0.3.0-rc.2 <0.4.0-0` 与 `^24.22.3 || >=26.13.1`。
- 核对 `.specify/memory/constitution.md` 目标宿主版本修订已按用户许可同步（或显式记录为待确认项）。
- 验收报告明确区分已通过、未通过与未执行项；`dev` 全部验收通过后一次性合并回 `main`。
