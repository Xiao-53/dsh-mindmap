# dsh-mindmap

面向 [DSH（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness) 的原生侧栏思维导图插件，可用于整理知识、梳理流程、项目架构可视化等。

在对话中通过 `/mindmap` 描述需求，由模型调用插件工具创建或局部修改导图，再在侧栏中阅读、拖动和探索内容。

## 功能

- **原生侧栏与暗色模式**：查看节点、关系、分组和可逐层下钻的多层子图，阅读富文本详情；自动同步 DSH 宿主深浅色主题，也可在目录页与阅读页一键手动切换。
- **渐进式 `/mindmap` Skill、轻量 DSL 与视图级局部增改**：通过精简路由入口与按需手册工具 `atlas_guide` 驱动建图与修图；支持数学/行内代码竖线原生安全与全量多错行号诊断的轻量 Markdown DSL、视图级局部读写（`viewIds`）及两步删除确认（`previewToken`），自动在 `dsh-knowledge-maps/.drafts/` 生成规范草稿并最小差异更新，不覆盖未改正文与手动布局，旧格式导图静默原子升级。
- **公式、实时 Markdown 与原生 SVG 图表/示意图**：节点标题、摘要与连线胶囊统一支持行内 Markdown 与 LaTeX（KaTeX）渲染（标题与摘要支持原位编辑）；详情正文支持所见即所得实时预览、图片插入/拖动、7 类原生 SVG `dsh-plot` 数据图表（函数图、柱状图、折线图、面积图、散点图、饼图、环形图）以及白名单安全静态矢量示意图 `dsh-svg`，自动适配亮/暗主题并支持 30 步撤销/重做。
- **内容引用与定点插入**：可将节点、选中正文、已有图表或指定正文插入位置（「添加此位置到正文」）加入 DSH 输入框并保留已有草稿，由用户手动发送请求，点击引用即可回跳来源。
- **智能排版、聚焦与管理页**：基于真实卡片高度联合求解纵向与田字型排版，支持跨段对齐、外侧拱桥走线、四维防遮盖连线胶囊、详情紧凑层叠关联胶囊与单击提层高亮 / 双击进入子图；点击节点与胶囊按扣除详情栏后的可视区域智能居中聚焦；支持「整理未锁定节点」与「全部导图」单层文件夹拖放插排、双击进入与再单击重命名。
- **失败创建清理与离线互动导出**：在回收站标题旁的「未完成创建」中安全清理失败记录；导出独立 HTML 可在断网下自由拖动节点、切换排版、查看公式图表与切换明暗外观。
- **本地文件存储与高速保存**：地图结构（`map.json`）、节点 Markdown 正文与布局（`layout.json`）分别保存，支持高速无感保存、版本冲突保护与中断自动无损恢复，便于持续维护与局部修订。

## 界面预览

![DSH 思维导图主界面与公式编辑预览](docs/images/interface-preview.png)

## 环境要求

- 插件 `0.5.x` 面向 DSH `>=0.3.0-rc.2 <0.4.0-0`，要求 Node.js `^24.22.3 || >=26.13.1`。
- 旧宿主 DSH `0.2.x` 请继续使用插件 `0.4.x`（支持 `0.2.2-alpha.3` 起的 `0.2.x`，已于 `0.2.2-rc.3`、`0.2.2-rc.5` 验证）。

两个系列均使用原生侧栏，无需 Better Sidebar。安装前请按宿主版本选择对应的已发布版本。

## 安装

本插件现统一使用 npm 作用域包名 **`@xiao-53/dsh-mindmap`** 发布（对应 Release 附件 `xiao-53-dsh-mindmap-<版本>.tgz`）。

### 方式一：通过 npm 安装（推荐）

在终端中将插件安装到当前使用的 DSH profile：

```powershell
dsh plugin --profile <当前profile> add @xiao-53/dsh-mindmap
```

也可以直接把下面这段话发给 DSH，让它帮你安装：

```text
请帮我安装 @xiao-53/dsh-mindmap 思维导图插件。
npm 包名：@xiao-53/dsh-mindmap
项目地址：https://github.com/Xiao-53/dsh-mindmap
请安装到我当前使用的 DSH profile，保留已有配置，
并在完成后告诉我是否需要重启或重新加载。
```

### 方式二：通过 GitHub Release 安装包安装

前往 [Releases](https://github.com/Xiao-53/dsh-mindmap/releases) 下载与宿主匹配的 `xiao-53-dsh-mindmap-<版本>.tgz`，然后执行：

```powershell
dsh plugin --profile <当前profile> add <安装包绝对路径>/xiao-53-dsh-mindmap-<版本>.tgz
```

或将安装包路径发给 DSH 协助安装。安装完成并按提示重启或重新加载后，在原生右侧栏中打开“思维导图”。

### 从 0.3.12 等旧版升级说明

> [!IMPORTANT]
> 若你当前 profile 安装的是 **`0.3.12` 或更早版本的无作用域旧包名 `dsh-mindmap`**（含旧版 `dsh-mindmap-*.tgz`），由于包名已变更为 `@xiao-53/dsh-mindmap`，**同一 profile 不能同时存在两个包名**，升级前必须先卸载旧包再安装新版：
>
> ```powershell
> dsh plugin --profile <当前profile> remove dsh-mindmap
> dsh plugin --profile <当前profile> add @xiao-53/dsh-mindmap
> ```
>
> 也可在 DSH Market 中先卸载旧的 `dsh-mindmap`，再重新安装 `@xiao-53/dsh-mindmap`。卸载插件不会删除工作区 `dsh-knowledge-maps/` 下的已有思维导图文件。

## 使用

在 DSH 输入框选择或输入 `/mindmap`，补充具体需求后手动发送，例如：

```text
/mindmap 介绍一下一战爆发前国际关系。
```

也可以指定已有地图，要求补充节点、调整关系或修改正文。保存成功后，插件会刷新并打开目标导图。

数据默认保存在当前工作区的 `dsh-knowledge-maps/` 下，每张地图使用独立目录，包含 `map.json`、Markdown 正文和 `layout.json`。

## 当前状态

当前正式版本为 **0.4.9**。查看 [v0.4.9 发布与安装包](https://github.com/Xiao-53/dsh-mindmap/releases/tag/v0.4.9)。

## 许可证

[MIT License](LICENSE)
