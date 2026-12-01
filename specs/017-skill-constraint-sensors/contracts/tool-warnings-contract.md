# Interface Contract: Atlas 工具非阻塞软告警返回契约

**Feature**: `017-skill-constraint-sensors`  
**Applies to**: `atlas_create`、`atlas_preview`、`atlas_apply`（DSH 原生工具与独立 stdio MCP 共享 `AtlasToolEngine`）

## 1. 请求契约变更

- **无请求参数破坏性变更**：6 个既有工具名称、Zod 输入 Schema、权限与删除预览令牌机制保持 100% 不变。

## 2. 成功 / 预览返回负载扩展

仅当检测到至少 1 条软告警时，在既有成功（`status: 'success'`）或预览（`status: 'preview'`）返回对象上附加以下可选字段；零告警时**完全省略**：

```json
{
  "status": "success",
  "operationId": "op-001",
  "mapId": "map-...",
  "affectedIds": ["loss", "step"],
  "fingerprint": "...",
  "summary": "思维导图已创建",
  "warnings": [
    {
      "code": "indented_dsh_plot",
      "severity": "P0",
      "scope": "node:loss",
      "message": "节点 loss 正文存在缩进在列表或引用块内的 dsh-plot 图块，前端将静默退化为普通代码块。",
      "fixHint": "请将该 dsh-plot 围栏取消缩进并移至 Markdown 顶层，前后各保留一个空行。"
    }
  ],
  "warningsTruncated": 2
}
```

### 字段不变量
1. `warnings?: AtlasWarning[]`：非空数组；存在时每项必含 `code`、`severity`（`'P0' | 'P1' | 'P2'`）、`scope`、`message`、`fixHint`。
2. `warningsTruncated?: number`：仅当告警总数超出单次上限（12 条）且实际发生低优先级截断时出现，值为被省略的告警条数（正整数）。
3. **非阻塞语义**：软告警绝不将 `status: 'success'` 或 `status: 'preview'` 变为异常；既有硬错误（`invalid_data`、`preview_required`、`version_conflict` 等）行为完全保持不变。
4. **幂等重放一致**：`atlas_create` / `atlas_apply` 同 `operationId` 同请求重放时，返回与首次提交完全一致的 `warnings` 与 `warningsTruncated`。
5. **无变更省略**：`noChange: true` 时不附加 `warnings`。

## 3. 9 项告警码与正向 `fixHint` 规范

| `code` | `severity` | 核心 `fixHint` 指向 |
|---|---|---|
| `indented_dsh_plot` | `P0` | 取消缩进移至 Markdown 顶层并前后留空行 |
| `invalid_katex_syntax` | `P0` | 修正出错 LaTeX 片段；若在标题含绝对值/范数，改用 `\lvert`/`\lVert`/`\mid` |
| `view_node_overflow` | `P1` | 除非用户明确要求同页平铺，建议拆出 `-> sub:` 子图（超 25 提示布局寻优降级） |
| `shallow_subgraph` | `P1` | 建议扩充至至少 4 个实质子节点，或合并回父视图/父节点正文 |
| `group_density_extreme` | `P1` | 建议将大组拆为 2 个相邻分组（每组 2–6 节点）或合并过多单卡组/归入分组 |
| `zero_edge_or_spaghetti` | `P1` | 核查真实依赖补全主干连线，或收敛高连接度节点的跨组接口 |
| `edge_label_likely_truncated` | `P2` | 将连线标签压缩为 2–6 汉字短语或省略 |
| `card_text_imbalance` | `P2` | 凝练标题（4–12 字）与摘要（20–55 字），保持同组摘要篇幅相近、长说明下沉正文 |
| `subgraph_parent_missing_note` | `P2` | 为带子图父节点补充模块总览、边界契约与核心结论正文 |
