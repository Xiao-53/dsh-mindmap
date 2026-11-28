import { z } from 'zod'
import type { AtlasToolName } from '../server/tools/engine.ts'

export interface JsonSchemaObject {
  type: 'object'
  properties?: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
  [key: string]: unknown
}

const CATEGORY_ENUM = ['blue', 'sage', 'plum', 'gold', 'terra'] as const
const ICON_ENUM = [
  'book',
  'atom',
  'layers',
  'branch',
  'target',
  'spark',
  'flask',
  'check',
  'alert',
  'formula',
  'link',
  'grid',
  'idea',
  'arrows',
] as const
const RELATION_TYPE_ENUM = ['dependency', 'supplement'] as const
const CHANGE_OP_ENUM = [
  'set_map_title',
  'add_node',
  'update_node',
  'insert_note_content',
  'set_note',
  'remove_note',
  'add_view',
  'update_view',
  'set_child_view',
  'add_group',
  'update_group',
  'remove_group',
  'put_occurrence',
  'remove_occurrence',
  'add_relation',
  'update_relation',
  'remove_relation',
  'set_view_relations',
  'delete_node',
  'delete_view',
] as const

const ID_STRING = { type: 'string' }
const NULLABLE_ID_STRING = { type: ['string', 'null'] }

const GROUP_SCHEMA = {
  type: 'object',
  properties: {
    id: ID_STRING,
    title: { type: 'string', minLength: 1 },
    number: { type: 'string' },
    category: { type: 'string', enum: [...CATEGORY_ENUM] },
  },
  required: ['id', 'title', 'number', 'category'],
  additionalProperties: false,
}

const OCCURRENCE_SCHEMA = {
  type: 'object',
  properties: {
    nodeId: ID_STRING,
    groupId: ID_STRING,
  },
  required: ['nodeId'],
  additionalProperties: false,
}

const VIEW_SCHEMA = {
  type: 'object',
  properties: {
    id: ID_STRING,
    title: { type: 'string', minLength: 1 },
    parentViewId: { type: ['string', 'null'], description: '父视图 ID；根视图传 null' },
    centerNodeId: ID_STRING,
    groups: { type: 'array', items: GROUP_SCHEMA },
    occurrences: { type: 'array', items: OCCURRENCE_SCHEMA },
    relationIds: { type: 'array', items: ID_STRING },
  },
  required: ['id', 'title', 'parentViewId', 'groups', 'occurrences', 'relationIds'],
  additionalProperties: false,
}

const RELATION_SCHEMA = {
  type: 'object',
  properties: {
    id: ID_STRING,
    fromNodeId: ID_STRING,
    toNodeId: ID_STRING,
    type: { type: 'string', enum: [...RELATION_TYPE_ENUM] },
    label: { type: 'string' },
  },
  required: ['id', 'fromNodeId', 'toNodeId', 'type'],
  additionalProperties: false,
}

const BASE_NODE_SCHEMA = {
  type: 'object',
  properties: {
    id: ID_STRING,
    title: { type: 'string', minLength: 1 },
    summary: { type: 'string' },
    category: { type: 'string', enum: [...CATEGORY_ENUM] },
    icon: { type: 'string', enum: [...ICON_ENUM] },
  },
  required: ['id', 'title', 'summary', 'category', 'icon'],
  additionalProperties: false,
}

const CREATE_NODE_SCHEMA = {
  ...BASE_NODE_SCHEMA,
  properties: {
    ...BASE_NODE_SCHEMA.properties,
    childViewId: ID_STRING,
  },
}

const CHANGES_ARRAY_SCHEMA = {
  type: 'array',
  minItems: 1,
  description:
    '有序变更列表。每项必填 op 及对应字段：'
    + 'set_map_title{title} | add_node{node} | update_node{nodeId,fields} | '
    + 'set_note{nodeId,markdown|markdownFile} | remove_note{nodeId} | insert_note_content{nodeId,anchor,kind,markdown|markdownFile} | '
    + 'add_view{view} | update_view{viewId,fields} | set_child_view{nodeId,viewId} | '
    + 'add_group{viewId,group} | update_group{viewId,groupId,fields} | remove_group{viewId,groupId} | '
    + 'put_occurrence{viewId,nodeId,groupId?} | remove_occurrence{viewId,nodeId} | '
    + 'add_relation{relation} | update_relation{relationId,fields} | remove_relation{relationId} | '
    + 'set_view_relations{viewId,relationIds} | delete_node{nodeId} | delete_view{viewId}',
  items: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: [...CHANGE_OP_ENUM] },
      title: { type: 'string', minLength: 1 },
      nodeId: ID_STRING,
      viewId: NULLABLE_ID_STRING,
      groupId: ID_STRING,
      relationId: ID_STRING,
      relationIds: { type: 'array', items: ID_STRING },
      markdown: { type: 'string' },
      markdownFile: { type: 'string', description: '可选（与 markdown 二选一）：本地 .md 文件路径，读取原文作为正文，免 JSON 转义' },
      kind: { type: 'string', enum: ['inline_formula', 'display_formula', 'plot'] },
      anchor: { type: 'object', description: '用户正文位置引用 anchor 对象' },
      node: BASE_NODE_SCHEMA,
      view: VIEW_SCHEMA,
      group: GROUP_SCHEMA,
      relation: RELATION_SCHEMA,
      fields: { type: 'object', description: 'update_* 局部更新字段' },
    },
    required: ['op'],
    additionalProperties: false,
  },
}

const NOTE_ENTRIES_SCHEMA = {
  type: 'array',
  description: '节点 Markdown 详情数组 [{ nodeId, markdown }]。',
  items: {
    type: 'object',
    properties: {
      nodeId: ID_STRING,
      markdown: { type: 'string' },
    },
    required: ['nodeId', 'markdown'],
    additionalProperties: false,
  },
}

const COMPACT_TOOL_SCHEMAS: Partial<Record<AtlasToolName, JsonSchemaObject>> = {
  atlas_read: {
    type: 'object',
    properties: {
      mapId: ID_STRING,
      nodeIds: { type: 'array', items: ID_STRING },
      viewIds: { type: 'array', items: ID_STRING },
      query: { type: 'string' },
      cursor: { type: 'string' },
      format: {
        type: 'string',
        enum: ['json', 'dsl'],
        description: '结构返回格式：默认 json；传 dsl 返回轻量 Markdown DSL（约省 65% token，可直接落盘编辑后用 dslFile 更新）',
      },
    },
    required: ['mapId'],
    additionalProperties: false,
  },
  atlas_create: {
    type: 'object',
    properties: {
      dslFile: {
        type: 'string',
        description: '最推荐（最省 token）：本地 .atlas.md 轻量 Markdown DSL 结构文件路径，配合 notesDir（各节点 <nodeId>.md）使用。',
      },
      dsl: {
        type: 'string',
        description: '可选：行内 Markdown DSL 结构文本（小图可直接传）。',
      },
      payloadFile: {
        type: 'string',
        description: '可选：本地 JSON 草稿文件路径（含 operationId、content 及可选 notesDir/noteEntries/notes）。',
      },
      notesDir: {
        type: 'string',
        description: '大导图首选：存放节点原文 Markdown 的本地目录路径，按 <nodeId>.md 自动读取，免 JSON 转义。',
      },
      operationId: { ...ID_STRING, description: '幂等操作 ID（与 dslFile/payloadFile 同用时可覆盖文件内字段）' },
      content: {
        type: 'object',
        properties: {
          title: { type: 'string', minLength: 1 },
          rootViewId: ID_STRING,
          nodes: { type: 'array', items: CREATE_NODE_SCHEMA },
          views: { type: 'array', items: VIEW_SCHEMA },
          relations: { type: 'array', items: RELATION_SCHEMA },
        },
        required: ['title', 'rootViewId', 'nodes', 'views', 'relations'],
        additionalProperties: false,
      },
      noteEntries: NOTE_ENTRIES_SCHEMA,
      notes: {
        type: 'object',
        description: '兼容旧格式：nodeId -> markdown 映射。',
        additionalProperties: { type: 'string' },
      },
    },
    additionalProperties: false,
  },
  atlas_preview: {
    type: 'object',
    properties: {
      dslFile: {
        type: 'string',
        description: '推荐（大改/更新旧图）：编辑后的 .atlas.md DSL 路径，自动与当前导图计算最小变更差异（未改动节点保留原正文与手动位置）。',
      },
      dsl: { type: 'string', description: '可选：行内编辑后的 Markdown DSL 文本。' },
      notesDir: { type: 'string', description: '可选：仅放本次新增或修改的 <nodeId>.md 笔记目录，未提及节点保留原正文。' },
      noteEntries: NOTE_ENTRIES_SCHEMA,
      notes: { type: 'object', additionalProperties: { type: 'string' } },
      payloadFile: {
        type: 'string',
        description: '可选：本地 JSON 变更草稿文件路径（含 mapId、expectedFingerprint、changes）。',
      },
      migrateLegacy: {
        type: 'boolean',
        description: '可选：设为 true 时同时预览/校验旧格式（v1/columns 布局、旧 dsh-plot、旧图片链接）自动升级。',
      },
      mapId: ID_STRING,
      expectedFingerprint: { type: 'string', minLength: 1 },
      changes: CHANGES_ARRAY_SCHEMA,
    },
    additionalProperties: false,
  },
  atlas_apply: {
    type: 'object',
    properties: {
      dslFile: {
        type: 'string',
        description: '推荐（大改/更新旧图）：编辑后的 .atlas.md DSL 路径，自动计算最小差异提交；与 atlas_preview 共用同一文件可无缝接 previewToken。',
      },
      dsl: { type: 'string', description: '可选：行内编辑后的 Markdown DSL 文本。' },
      notesDir: { type: 'string', description: '可选：仅放本次新增或修改的 <nodeId>.md 笔记目录，未提及节点保留原正文。' },
      noteEntries: NOTE_ENTRIES_SCHEMA,
      notes: { type: 'object', additionalProperties: { type: 'string' } },
      payloadFile: {
        type: 'string',
        description: '可选：本地 JSON 变更草稿文件路径，可与 atlas_preview 共用。',
      },
      migrateLegacy: {
        type: 'boolean',
        description: '可选：设为 true 时在同一次原子事务中升级旧版 v1/columns 布局、旧 dsh-plot 图块与旧图片引用（也可不传 changes 单独执行纯升级）。',
      },
      mapId: ID_STRING,
      expectedFingerprint: { type: 'string', minLength: 1 },
      operationId: ID_STRING,
      previewToken: { type: 'string' },
      changes: CHANGES_ARRAY_SCHEMA,
    },
    additionalProperties: false,
  },
}

export function zodToMcpInputSchema(schema: z.ZodType, toolName?: AtlasToolName): JsonSchemaObject {
  if (toolName && COMPACT_TOOL_SCHEMAS[toolName]) {
    return COMPACT_TOOL_SCHEMAS[toolName]!
  }

  const root = z.toJSONSchema(schema) as Record<string, any>
  const defs: Record<string, any> = root.$defs ?? root.definitions ?? {}

  function inline(node: any, seen = new Set<string>()): any {
    if (!node || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(item => inline(item, seen))

    if (typeof node.$ref === 'string') {
      const refName = node.$ref.replace(/^#\/(?:\$defs|definitions)\//, '')
      if (seen.has(node.$ref) || !defs[refName]) {
        const { $ref: _ignored, ...rest } = node
        return Object.keys(rest).length ? inline(rest, seen) : {}
      }
      const nextSeen = new Set(seen)
      nextSeen.add(node.$ref)
      const resolved = inline(defs[refName], nextSeen)
      const { $ref: _ignored, ...rest } = node
      return Object.keys(rest).length ? { ...resolved, ...inline(rest, nextSeen) } : resolved
    }

    const out: Record<string, any> = {}
    for (const [key, value] of Object.entries(node)) {
      if (key === '$schema' || key === '$defs' || key === 'definitions') continue
      out[key] = inline(value, seen)
    }
    return out
  }

  const converted = inline(root)
  if (!converted || typeof converted !== 'object' || converted.type !== 'object') {
    return { type: 'object', properties: {}, additionalProperties: false }
  }
  return converted as JsonSchemaObject
}
