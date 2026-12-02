# 原生 SVG 图表（`dsh-plot`）参考

由插件原生 SVG 渲染，自动适配亮/暗主题与悬停读数。结构、架构、流程、时序与实体关系优先用主画布和子图表达，不生成 Mermaid 代码块。

## 触发范围与格式要求

- **函数图（`function`）**：可主动配图。
- **统计图（`bar` / `line` / `area` / `scatter` / `pie` / `donut`）**：仅在用户要求且材料提供真实数值时绘制，缺数据时说明或向用户确认，不虚构数值。
- **顶层围栏**：```` ```dsh-plot ```` 必须位于 Markdown **顶层**（0–3 空格缩进，不缩进在列表项或引用块内），前后各留空行，内部仅放一段合法 JSON 且无空行。
- **图块 ID**：`id` 在单篇笔记内唯一；修改已有图块时保留原 `id`。

## 7 种图型 JSON 写法

### 1. 函数图（`function`）
1–3 条表达式（各 ≤ 256 字符，`label` 可选）；支持 `x`、`pi`/`e`、四则、显式乘号 `*`、括号、幂 `^` 与 `sin`/`cos`/`tan`/`sqrt`/`abs`/`exp`/`ln`（弧度制）；`xRange`/`yRange` 默认 `[-5,5]`，须严格递增。

```dsh-plot
{"version":1,"id":"beta-curve","kind":"function","title":"不同选择性系数下的相平衡曲线","xRange":[0,1],"yRange":[0,1],"series":[{"label":"β=1","expression":"x"},{"label":"β=3","expression":"3*x/(1+2*x)"}]}
```

### 2. 柱状 / 折线 / 面积图（`bar` / `line` / `area`）
1–3 系列，每系列 1–100 个等长值（`null` 表缺值，`0` 为已知值）；`bar` 必给等长 `categories`，`line`/`area` 可省 `categories` 按 1 起的序号绘制。

```dsh-plot
{"version":1,"id":"counts","kind":"bar","categories":["甲","乙"],"series":[{"label":"计数","unit":"次","values":[0,3]}]}
```

### 3. 散点图（`scatter`）
1–3 系列，每系列 1–200 对有限数 `[x,y]`；`xRange`/`yRange`、`xLabel`/`yLabel`、`unit` 可选。

```dsh-plot
{"version":1,"id":"corr","kind":"scatter","xLabel":"时间","yLabel":"误差","series":[{"label":"样本","unit":"ms","points":[[1,12],[2,8]]}]}
```

### 4. 饼图 / 环形图（`pie` / `donut`）
1–12 项非负数值且至少一项 `> 0`；`unit` 可选。

```dsh-plot
{"version":1,"id":"share","kind":"donut","unit":"%","items":[{"label":"计算","value":60},{"label":"通信","value":40}]}
```
