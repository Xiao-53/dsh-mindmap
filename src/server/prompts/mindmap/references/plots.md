# 原生 SVG 图表与示意图参考（`dsh-plot` / `dsh-svg`）

插件提供两类原生 SVG 视觉块，均自动适配亮/暗主题与离线 HTML 导出，并共用拖拽排序、右键引用与 `insertNote`（`kind: "plot"`）。宏观知识结构与模块层级仍优先用主画布和子图表达，不生成 Mermaid 代码块。

## 选型分流

- **解析函数曲线 / 统计数值数据** → 使用 ```` ```dsh-plot ````（7 类数据图：`function` / `bar` / `line` / `area` / `scatter` / `pie` / `donut`，自动采样与悬停读数）。
  - `function` 可主动配图；统计图仅在用户要求且材料提供真实数值时绘制，不虚构数据。
- **原理示意图 / 几何图形 / 内存布局 / 局部流程或架构图** → 使用 ```` ```dsh-svg id="..." title="..." ````（白名单安全静态声明式 SVG）。

## 通用围栏规则

- **顶层围栏**：```` ```dsh-plot ```` 与 ```` ```dsh-svg ```` 必须位于 Markdown **顶层**（0–3 空格缩进，不要放进列表项或引用块内），前后各留空行。
- **图块 ID**：`id` 在单篇笔记内（跨 `dsh-plot` 与 `dsh-svg`）唯一，仅含字母、数字、`-`、`_`；修改已有图块时保留原 `id`。
- **正文支持空行**：围栏内可包含多行与空行，须以独立一行的闭合 ```` ``` ```` 结束。

---

## 一、数据图表（`dsh-plot`）7 种写法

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

---

## 二、通用声明式矢量图（`dsh-svg`）

在围栏头声明 `id="..."` 与 `title="..."`（标题支持行内 LaTeX），正文直接写原生多行 `<svg>`（无需 JSON 转义）。

### 可用语义 CSS 变量（自动适配亮/暗模式）

颜色请优先使用以下变量与 `currentColor`，避免写死纯黑/纯白：

- 文字与线条：`var(--atlas-ink)`、`var(--atlas-muted)`、`var(--atlas-subtle)`、`var(--atlas-border)`、`var(--atlas-grid)`
- 表面底色：`var(--atlas-surface)`、`var(--atlas-surface-alt)`
- 语义强调：`var(--atlas-accent)`、`var(--atlas-accent-soft)`、`var(--atlas-ok)`、`var(--atlas-warn)`、`var(--atlas-danger)`
- 多系列色板：`var(--atlas-series-1)` ~ `var(--atlas-series-6)`

### 严格安全约束

1. 根 `<svg>` **必须**声明合法正尺寸 `viewBox="minX minY width height"`，无需写死像素 `width`/`height`。
2. 仅允许静态 SVG 标签：`svg`、`g`、`defs`、`title`、`desc`、`symbol`、`path`、`rect`、`circle`、`ellipse`、`line`、`polyline`、`polygon`、`text`、`tspan`、`marker`、`linearGradient`、`radialGradient`、`stop`、`clipPath`、`mask`、`pattern`、`use`。
3. **严格禁止**：`<script>`、`<foreignObject>`、`<iframe>`、`<object>`、`<embed>`、`<image>`、`<style>`、`<animate*>`、`<set>`、任何 `on*` 事件属性，以及一切 `javascript:` / `data:` / `http:` / `https:` / `//` 外链。
4. `url(#id)` 与 `<use href="#id">` 仅允许引用**本图块内部声明**的 `id`（渲染时自动加图块前缀隔离，不会与同页其他图冲突）；源码 ≤ 128 KiB、元素 ≤ 1000。

### 范例 1：请求处理流水线（带箭头标记）

```dsh-svg id="req-pipeline" title="请求处理流水线"
<svg viewBox="0 0 460 110">
  <defs>
    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--atlas-subtle)"/>
    </marker>
  </defs>

  <rect x="16" y="30" width="110" height="48" rx="8" fill="var(--atlas-accent-soft)" stroke="var(--atlas-accent)" stroke-width="1.5"/>
  <text x="71" y="59" text-anchor="middle" font-size="13" fill="var(--atlas-ink)">词法扫描</text>

  <line x1="126" y1="54" x2="170" y2="54" stroke="var(--atlas-subtle)" stroke-width="1.5" marker-end="url(#arrow)"/>

  <rect x="174" y="30" width="112" height="48" rx="8" fill="var(--atlas-surface-alt)" stroke="var(--atlas-border)" stroke-width="1.5"/>
  <text x="230" y="59" text-anchor="middle" font-size="13" fill="var(--atlas-ink)">白名单净化</text>

  <line x1="286" y1="54" x2="330" y2="54" stroke="var(--atlas-subtle)" stroke-width="1.5" marker-end="url(#arrow)"/>

  <rect x="334" y="30" width="110" height="48" rx="8" fill="var(--atlas-surface-alt)" stroke="var(--atlas-ok)" stroke-width="1.5"/>
  <text x="389" y="59" text-anchor="middle" font-size="13" fill="var(--atlas-ink)">安全渲染</text>
</svg>
```

### 范例 2：栈帧内存布局示意

```dsh-svg id="stack-frame" title="函数栈帧布局"
<svg viewBox="0 0 340 132">
  <rect x="40" y="12" width="200" height="32" rx="4" fill="var(--atlas-accent-soft)" stroke="var(--atlas-accent)" stroke-width="1.2"/>
  <text x="140" y="33" text-anchor="middle" font-size="12" fill="var(--atlas-ink)">返回地址 (Return Addr)</text>

  <rect x="40" y="48" width="200" height="32" rx="4" fill="var(--atlas-surface-alt)" stroke="var(--atlas-border)" stroke-width="1.2"/>
  <text x="140" y="69" text-anchor="middle" font-size="12" fill="var(--atlas-ink)">旧帧指针 (Saved FP)</text>

  <rect x="40" y="84" width="200" height="36" rx="4" fill="var(--atlas-surface-alt)" stroke="var(--atlas-series-3)" stroke-width="1.2"/>
  <text x="140" y="106" text-anchor="middle" font-size="12" fill="var(--atlas-ink)">局部变量区 (Locals)</text>

  <text x="254" y="32" font-size="11" fill="var(--atlas-muted)">高地址</text>
  <text x="254" y="106" font-size="11" fill="var(--atlas-muted)">低地址 ↓</text>
</svg>
```
