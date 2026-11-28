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
    '有序变更列表。每项必填 op 及该操作所需字段：'
    + 'set_map_title{title} | add_node{node} | update_node{nodeId,fields} | '
    + 'set_note{nodeId,markdown} | remove_note{nodeId} | insert_note_content{nodeId,anchor,kind,markdown} | '
    + 'add_view{view} | update_view{viewId,fields} | set_child_view{nodeId,viewId(string|null)} | '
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
      kind: { type: 'string', enum: ['inline_formula', 'display_formula', 'plot'] },
      anchor: { type: 'object', description: '用户正文位置引用中的 anchor 对象（仅 insert_note_content 使用）' },
      node: BASE_NODE_SCHEMA,
      view: VIEW_SCHEMA,
      group: GROUP_SCHEMA,
      relation: RELATION_SCHEMA,
      fields: { type: 'object', description: 'update_node / update_view / update_group / update_relation 要局部更新的字段' },
    },
    required: ['op'],
    additionalProperties: false,
  },
}

const COMPACT_TOOL_SCHEMAS: Partial<Record<AtlasToolName, JsonSchemaObject>> = {
  atlas_create: {
    type: 'object',
    properties: {
      operationId: { ...ID_STRING, description: '本次创建的幂等操作 ID（完全相同请求重试时复用）' },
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
      noteEntries: {
        type: 'array',
        description: '推荐：节点 Markdown 详情列表（每项 { nodeId, markdown }）。相比自由字典 notes 更稳定，避免大批量或含短横线 ID 时序列化为 null；无笔记可省略或传 []。',
        items: {
          type: 'object',
          properties: {
            nodeId: ID_STRING,
            markdown: { type: 'string' },
          },
          required: ['nodeId', 'markdown'],
          additionalProperties: false,
        },
      },
      notes: {
        type: 'object',
        description: '兼容旧格式：nodeId 到 Markdown 字符串的映射（与 noteEntries 二选一，优先使用 noteEntries）。',
        additionalProperties: { type: 'string' },
      },
    },
    required: ['operationId', 'content'],
    additionalProperties: false,
  },
  atlas_preview: {
    type: 'object',
    properties: {
      mapId: ID_STRING,
      expectedFingerprint: { type: 'string', minLength: 1 },
      changes: CHANGES_ARRAY_SCHEMA,
    },
    required: ['mapId', 'expectedFingerprint', 'changes'],
    additionalProperties: false,
  },
  atlas_apply: {
    type: 'object',
    properties: {
      mapId: ID_STRING,
      expectedFingerprint: { type: 'string', minLength: 1 },
      operationId: ID_STRING,
      previewToken: { type: 'string' },
      changes: CHANGES_ARRAY_SCHEMA,
    },
    required: ['mapId', 'expectedFingerprint', 'operationId', 'changes'],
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
