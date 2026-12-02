---
name: mindmap
description: 在工作区创建、读取、演进与局部修改思维导图，支持多层下钻子图、行内 Markdown/LaTeX 公式与原生 SVG 图表；适用于整理知识体系、学术论文、系统架构、业务流程与对比选型，或基于节点与正文引用定向改图。
whenToUse: 当用户需要把知识体系、论文、系统架构、业务流程或对比选型整理为可下钻的思维导图，或基于已有导图与节点引用进行局部增删改、补充公式与原生 SVG 图表时使用。
---

通过当前工作区的思维导图工具（`atlas_guide`、`atlas_list`、`atlas_read`、`atlas_create`、`atlas_preview`、`atlas_apply`、`atlas_cleanup_create`）操作导图。

## 任务路由

先判断用户意图，再按需调用 `atlas_guide` 读取对应手册（支持单次传入多个主题，例如 `topics: ["create", "plots"]`；若在文件系统直接浏览本技能目录，对应文档位于 `./references/`）：

1. **仅咨询能力、讨论思路或暂不建图**
   直接文字回复，不调用写工具。
2. **新建思维导图**
   调用 `atlas_guide({ topics: ["create"] })`（对应 [references/create.md](./references/create.md)）。
3. **读取或修改已有导图**（局部增改、节点/图表/正文位置引用、删除、清理未完成创建）
   调用 `atlas_guide({ topics: ["edit"] })`（对应 [references/edit.md](./references/edit.md)）。
4. **配图（函数/统计图 `dsh-plot` 或原理/几何/架构示意图 `dsh-svg`）**
   遇到明确解析函数、真实统计数据，或需要原理示意图/几何图/内存布局/局部架构图时，调用 `atlas_guide({ topics: ["plots"] })`（对应 [references/plots.md](./references/plots.md)）。

## 通用约束

- 正式目录 `dsh-knowledge-maps/<mapId>/` 只通过 `atlas_*` 工具读写，不直接用文件工具操作；草稿文件放在工具返回或工作区内的 `dsh-knowledge-maps/.drafts/YYYYMMDD-<主题简名>/`。
- 只依据真实材料建模与写作，不编造统计数据、来源或路径，不确定项标明待核实。
- 工具报错时按返回诊断与行号局部修复后重试；权限、审批或恢复类错误如实反馈。
