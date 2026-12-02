import type { z } from 'zod'
import { GUIDE_TOPICS } from '../shared/authoring-policy.ts'
import type { AtlasToolName } from '../server/tools/engine.ts'

export interface JsonSchemaObject {
  type: 'object'
  properties?: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
  [key: string]: unknown
}

const ID_STRING = { type: 'string' }

const INSERT_NOTE_SCHEMA = {
  type: 'object',
  description: '可选（与 dsl/dslFile/notesDir/removeNoteIds 互斥）：仅用于 DSH 侧栏右键正文位置引用定点插入单个公式或图表',
  properties: {
    nodeId: ID_STRING,
    anchor: { type: 'object', description: '用户正文位置引用 anchor 对象' },
    kind: { type: 'string', enum: ['inline_formula', 'display_formula', 'plot'] },
    markdown: { type: 'string', minLength: 1 },
  },
  required: ['nodeId', 'anchor', 'kind', 'markdown'],
  additionalProperties: false,
}

const UNIFIED_TOOL_SCHEMAS: Record<AtlasToolName, JsonSchemaObject> = {
  atlas_guide: {
    type: 'object',
    properties: {
      topics: {
        type: 'array',
        items: { type: 'string', enum: [...GUIDE_TOPICS] },
        minItems: 1,
        maxItems: GUIDE_TOPICS.length,
        description: '按需读取的导图创作手册主题：create（新建与 DSL 语法）、edit（读取与局部修改）、plots（原生 SVG dsh-plot 图表）',
      },
    },
    required: ['topics'],
    additionalProperties: false,
  },
  atlas_list: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  atlas_read: {
    type: 'object',
    properties: {
      mapId: ID_STRING,
      nodeIds: { type: 'array', items: ID_STRING },
      viewIds: { type: 'array', items: ID_STRING },
      query: { type: 'string' },
      cursor: { type: 'string' },
    },
    required: ['mapId'],
    additionalProperties: false,
  },
  atlas_create: {
    type: 'object',
    properties: {
      operationId: { type: 'string', description: '本次创建的幂等操作 ID（同请求重试保持不变）' },
      dsl: {
        type: 'string',
        description: '轻量 Markdown DSL 结构文本（与 dslFile 二选一）；工具会自动存为 .drafts/YYYYMMDD-<主题>/map.atlas.md 并建好 notes/ 目录',
      },
      dslFile: {
        type: 'string',
        description: '位于 dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径（与 dsl 二选一，校验失败修复草稿后传此项重调）',
      },
      notesDir: {
        type: 'string',
        description: '可选：位于 dsh-knowledge-maps/.drafts/YYYYMMDD-<主题>/ 内的原生 Markdown 笔记目录路径（按 <nodeId>.md 读取，禁止空文件）',
      },
    },
    required: ['operationId'],
    additionalProperties: false,
  },
  atlas_preview: {
    type: 'object',
    properties: {
      mapId: ID_STRING,
      expectedFingerprint: { type: 'string', minLength: 1 },
      dsl: { type: 'string', description: '可选：修改后的轻量 Markdown DSL 文本（与 dslFile 二选一；本工具只读不落盘）' },
      dslFile: { type: 'string', description: '可选：位于 .drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径' },
      notesDir: { type: 'string', description: '可选：位于 .drafts/YYYYMMDD-<主题>/ 内的局部节点笔记目录路径' },
      removeNoteIds: { type: 'array', items: ID_STRING, description: '可选：显式清空正文的节点 ID 列表' },
      insertNote: INSERT_NOTE_SCHEMA,
    },
    required: ['mapId', 'expectedFingerprint'],
    additionalProperties: false,
  },
  atlas_apply: {
    type: 'object',
    properties: {
      mapId: ID_STRING,
      expectedFingerprint: { type: 'string', minLength: 1 },
      operationId: { type: 'string', description: '本次变更的幂等操作 ID（同请求重试保持不变）' },
      previewToken: { type: 'string', description: '可选：存在删除影响时必填，取自 atlas_preview' },
      dsl: { type: 'string', description: '可选：修改后的轻量 Markdown DSL 文本（与 dslFile 二选一；非只读模式自动存为草稿）' },
      dslFile: { type: 'string', description: '可选：位于 .drafts/YYYYMMDD-<主题>/ 内的结构草稿文件路径' },
      notesDir: { type: 'string', description: '可选：位于 .drafts/YYYYMMDD-<主题>/ 内的局部节点笔记目录路径' },
      removeNoteIds: { type: 'array', items: ID_STRING, description: '可选：显式清空正文的节点 ID 列表' },
      insertNote: INSERT_NOTE_SCHEMA,
    },
    required: ['mapId', 'expectedFingerprint', 'operationId'],
    additionalProperties: false,
  },
  atlas_cleanup_create: {
    type: 'object',
    properties: {
      mapId: ID_STRING,
      operationId: ID_STRING,
    },
    required: ['mapId', 'operationId'],
    additionalProperties: false,
  },
}

export function zodToMcpInputSchema(_schema: z.ZodType, toolName: AtlasToolName): JsonSchemaObject {
  return UNIFIED_TOOL_SCHEMAS[toolName]
}
