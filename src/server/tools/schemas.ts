import { z } from 'zod'
import { GUIDE_TOPICS } from '../../shared/authoring-policy.ts'
import { mapSchema, idSchema } from '../../shared/validate-map.ts'
import { noteAnchorSchema, noteInsertKind } from '../../shared/note-position.ts'

const node = mapSchema.shape.nodes.element.omit({ notePath: true, childViewId: true })
const view = mapSchema.shape.views.element
const relation = mapSchema.shape.relations.element
const group = view.shape.groups.element
const op = (name: string, fields: Record<string, z.ZodType>) => z.strictObject({ op: z.literal(name), ...fields })

// 内部 candidate() 引擎专用的结构化原子变更 schema（不直接暴露给外部工具）
export const changesSchema = z.array(z.union([
  op('set_map_title', { title: z.string().trim().min(1) }),
  op('add_node', { node }),
  op('update_node', { nodeId: idSchema, fields: node.omit({ id: true }).partial() }),
  op('insert_note_content', { nodeId: idSchema, anchor: noteAnchorSchema, kind: noteInsertKind, markdown: z.string().min(1).max(136 * 1024) }),
  op('set_note', { nodeId: idSchema, markdown: z.string() }),
  op('remove_note', { nodeId: idSchema }),
  op('add_view', { view }),
  op('update_view', { viewId: idSchema, fields: view.pick({ title: true, parentViewId: true, centerNodeId: true }).partial() }),
  op('set_child_view', { nodeId: idSchema, viewId: idSchema.nullable() }),
  op('add_group', { viewId: idSchema, group }),
  op('update_group', { viewId: idSchema, groupId: idSchema, fields: group.omit({ id: true }).partial() }),
  op('remove_group', { viewId: idSchema, groupId: idSchema }),
  op('put_occurrence', { viewId: idSchema, nodeId: idSchema, groupId: idSchema.optional() }),
  op('remove_occurrence', { viewId: idSchema, nodeId: idSchema }),
  op('add_relation', { relation }),
  op('update_relation', { relationId: idSchema, fields: relation.omit({ id: true }).partial() }),
  op('remove_relation', { relationId: idSchema }),
  op('set_view_relations', { viewId: idSchema, relationIds: z.array(idSchema) }),
  op('delete_node', { nodeId: idSchema }),
  op('delete_view', { viewId: idSchema }),
])).min(1).refine(
  changes => changes.length === 1 || changes.every(change => change.op !== 'insert_note_content'),
  '一次只提交一处正文定位插入',
)

// 统一对外 7 工具 schema（DSH 与 MCP 共用）
export const guideSchema = z.strictObject({
  topics: z
    .array(z.enum(GUIDE_TOPICS))
    .min(1)
    .max(GUIDE_TOPICS.length)
    .describe('按需读取的导图创作手册主题：create（新建与 DSL 语法）、edit（读取与局部修改）、plots（原生 SVG dsh-plot 图表）'),
})

export const listSchema = z.strictObject({})

export const readSchema = z.strictObject({
  mapId: idSchema,
  nodeIds: z.array(idSchema).optional(),
  viewIds: z.array(idSchema).optional(),
  query: z.string().optional(),
  cursor: z.string().optional(),
})

export const createSchema = z.strictObject({
  operationId: idSchema.describe('本次创建的幂等操作 ID（同请求重试保持不变）'),
  dsl: z.string().min(1).optional().describe('轻量 Markdown DSL 结构文本（与 dslFile 二选一）；工具会自动存为 .drafts/YYYYMMDD-<主题>/map.atlas.md 并建好 notes/ 目录'),
  dslFile: z.string().min(1).optional().describe('位于 dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径（与 dsl 二选一，校验失败修复草稿后传此项重调）'),
  notesDir: z.string().min(1).optional().describe('可选：位于 dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/ 内的原生 Markdown 笔记目录路径（按 <nodeId>.md 读取，禁止空文件）'),
})

export const insertNoteSchema = z.strictObject({
  nodeId: idSchema,
  anchor: noteAnchorSchema,
  kind: noteInsertKind,
  markdown: z.string().min(1).max(136 * 1024),
})

export const previewSchema = z.strictObject({
  mapId: idSchema,
  expectedFingerprint: z.string().min(1),
  dsl: z.string().min(1).optional().describe('可选：修改后的轻量 Markdown DSL 文本（与 dslFile 二选一；本工具只读不落盘）'),
  dslFile: z.string().min(1).optional().describe('可选：位于 .drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径'),
  notesDir: z.string().min(1).optional().describe('可选：位于 .drafts/YYYYMMDD-<主题>/ 内的局部节点笔记目录路径'),
  removeNoteIds: z.array(idSchema).optional().describe('可选：显式清空正文的节点 ID 列表'),
  insertNote: insertNoteSchema.optional().describe('可选（与 dsl/dslFile/notesDir/removeNoteIds 互斥）：仅用于 DSH 侧栏右键正文位置引用定点插入单个公式或图表'),
})

export const applySchema = previewSchema.extend({
  operationId: idSchema.describe('本次变更的幂等操作 ID（同请求重试保持不变）'),
  previewToken: z.string().min(1).optional().describe('可选：存在删除影响时须提供 atlas_preview 返回的预览令牌'),
})

export const cleanupCreateSchema = z.strictObject({
  mapId: idSchema,
  operationId: idSchema,
})
