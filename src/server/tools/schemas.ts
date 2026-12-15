import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { GUIDE_TOPICS } from '../../shared/authoring-policy.ts'
import { noteAnchorSchema, noteInsertKind } from '../../shared/note-position.ts'
import { idSchema } from '../../shared/validate-map.ts'

// 统一对外 7 工具唯一 Zod 源（同时编译 DSH ParameterSchemaSpec 与扁平 MCP JSON Schema）
export const guideSchema = z.strictObject({
  topics: z
    .array(z.enum(GUIDE_TOPICS))
    .min(1)
    .max(GUIDE_TOPICS.length)
    .describe(
      '按需读取的导图创作手册主题：create（新建与 DSL 语法）、edit（读取与局部修改）、plots（原生 SVG dsh-plot/dsh-svg 图表）',
    ),
})

export const listSchema = z.strictObject({})

export const readSchema = z.strictObject({
  mapId: idSchema,
  nodeIds: z.array(idSchema).optional(),
  viewIds: z
    .array(idSchema)
    .optional()
    .describe('可选：仅返回指定视图的局部 DSL 与相关笔记；省略时返回整图 DSL'),
  query: z.string().optional(),
  cursor: z.string().optional(),
})

export const createSchema = z.strictObject({
  operationId: idSchema
    .optional()
    .describe('可选：幂等操作 ID（省略时自动生成；同请求重试复传同一 ID 可防重复创建）'),
  dsl: z
    .string()
    .min(1)
    .optional()
    .describe('轻量 Markdown DSL 文本（与 dslFile 二选一）；自动保存草稿并返回草稿路径'),
  dslFile: z
    .string()
    .min(1)
    .optional()
    .describe('草稿目录内的 DSL 文件路径（与 dsl 二选一，报错修草稿后重调用）'),
  notesDir: z
    .string()
    .min(1)
    .optional()
    .describe(
      '可选：草稿目录内的节点笔记目录，须为工作区相对完整路径（如 dsh-knowledge-maps/.drafts/20261215-主题/notes，按 <nodeId>.md 读取，禁止空文件或简写 "notes"）',
    ),
})

export const insertNoteSchema = z.strictObject({
  nodeId: idSchema,
  anchor: noteAnchorSchema.describe('用户正文位置引用 anchor 对象'),
  kind: noteInsertKind,
  markdown: z.string().min(1).max(136 * 1024),
})

export const previewSchema = z.strictObject({
  mapId: idSchema,
  expectedFingerprint: z.string().min(1),
  viewIds: z
    .array(idSchema)
    .optional()
    .describe('可选：视图级局部 DSL 更新作用域（仅更新指定视图及新增子图，保留其余视图）'),
  dsl: z
    .string()
    .min(1)
    .optional()
    .describe('可选：修改后的轻量 Markdown DSL 文本（与 dslFile 二选一）'),
  dslFile: z
    .string()
    .min(1)
    .optional()
    .describe('可选：草稿目录内的 DSL 文件路径'),
  notesDir: z
    .string()
    .min(1)
    .optional()
    .describe(
      '可选：草稿目录内的局部节点笔记目录，须为工作区相对完整路径（如 <suggestedDraftDir>/notes 或工具返回的 notesDir，禁止简写 "notes"）',
    ),
  removeNoteIds: z.array(idSchema).optional().describe('可选：显式清空正文的节点 ID 列表'),
  insertNote: insertNoteSchema
    .optional()
    .describe(
      '可选（与 dsl/dslFile/notesDir/removeNoteIds 互斥）：仅用于侧栏右键正文位置引用定点插入公式或图表',
    ),
})

export const applySchema = previewSchema.extend({
  operationId: idSchema
    .optional()
    .describe('可选：幂等操作 ID（省略时自动生成；同请求重试保持不变）'),
  previewToken: z
    .string()
    .min(1)
    .optional()
    .describe('可选：存在删除影响时传入 preview_required 或 atlas_preview 返回的确认令牌'),
})

export const cleanupCreateSchema = z.strictObject({
  mapId: idSchema,
  operationId: idSchema,
})

// ── 单源 Schema 编译器（Zod -> 扁平 IR -> DSH ParameterSchemaSpec / MCP JSON Schema）──

export interface JsonSchemaObject {
  type: 'object'
  properties?: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
  [key: string]: unknown
}

interface FlatSchemaNode {
  type: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean'
  description?: string
  enum?: readonly unknown[]
  minLength?: number
  minItems?: number
  maxItems?: number
  items?: FlatSchemaNode
  properties?: Record<string, FlatSchemaNode>
  required?: string[]
  additionalProperties?: boolean
  openObject?: boolean
}

function primitiveTypeOf(value: unknown): FlatSchemaNode['type'] {
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return 'string'
}

function flattenJsonSchema(schema: z.ZodType): FlatSchemaNode {
  const root = z.toJSONSchema(schema) as Record<string, any>
  const defs: Record<string, any> = root.$defs ?? root.definitions ?? {}

  function resolveRef(node: any, seen: Set<string>): any {
    if (!node || typeof node !== 'object') return node
    if (typeof node.$ref !== 'string') return node
    if (seen.has(node.$ref)) return { type: 'object', additionalProperties: true }
    const refName = node.$ref.replace(/^#\/(?:\$defs|definitions)\//, '')
    const target = defs[refName]
    if (!target) return { type: 'object', additionalProperties: true }
    const nextSeen = new Set(seen)
    nextSeen.add(node.$ref)
    const resolved = resolveRef(target, nextSeen)
    if (typeof node.description === 'string' && !resolved?.description) {
      return { ...resolved, description: node.description }
    }
    return resolved
  }

  function convert(rawNode: any, seen = new Set<string>()): FlatSchemaNode {
    const s = resolveRef(rawNode, seen)
    if (!s || typeof s !== 'object') return { type: 'object', openObject: true }
    const description = typeof s.description === 'string' ? s.description : undefined

    // 展平 anyOf / oneOf，彻底消除嵌套 union 爆炸与不兼容的 oneOf/anyOf/const
    if (Array.isArray(s.anyOf) || Array.isArray(s.oneOf)) {
      const branches = (s.anyOf ?? s.oneOf)
        .map((item: any) => resolveRef(item, seen))
        .filter((item: any) => item && item.type !== 'null')
      if (branches.length === 1) {
        const single = convert(branches[0], seen)
        return description && !single.description ? { ...single, description } : single
      }
      if (branches.length >= 2) {
        if (branches.every((b: any) => b.type === 'object')) {
          return { type: 'object', openObject: true, ...(description ? { description } : {}) }
        }
        if (branches.every((b: any) => b.const !== undefined)) {
          const values = branches.map((b: any) => b.const)
          return {
            type: primitiveTypeOf(values[0]),
            enum: values,
            ...(description ? { description } : {}),
          }
        }
        const first = convert(branches[0], seen)
        return description && !first.description ? { ...first, description } : first
      }
      return { type: 'object', openObject: true, ...(description ? { description } : {}) }
    }

    if (s.const !== undefined) {
      return {
        type: primitiveTypeOf(s.const),
        enum: [s.const],
        ...(description ? { description } : {}),
      }
    }

    let rawType = s.type
    if (Array.isArray(rawType)) {
      const nonNull = rawType.filter((t: string) => t !== 'null')
      rawType = nonNull[0] ?? 'string'
    }

    const type: FlatSchemaNode['type'] =
      rawType === 'object' ||
      rawType === 'array' ||
      rawType === 'string' ||
      rawType === 'number' ||
      rawType === 'integer' ||
      rawType === 'boolean'
        ? rawType
        : s.properties
          ? 'object'
          : s.items
            ? 'array'
            : 'string'

    const out: FlatSchemaNode = { type }
    if (description) out.description = description
    if (Array.isArray(s.enum) && s.enum.length) out.enum = [...s.enum]
    if (type === 'string' && typeof s.minLength === 'number' && s.minLength > 0) {
      out.minLength = s.minLength
    }
    if (type === 'array') {
      if (typeof s.minItems === 'number') out.minItems = s.minItems
      if (typeof s.maxItems === 'number') out.maxItems = s.maxItems
      if (s.items && !Array.isArray(s.items)) out.items = convert(s.items, seen)
    }
    if (type === 'object') {
      if (s.properties && typeof s.properties === 'object') {
        const properties: Record<string, FlatSchemaNode> = {}
        for (const [k, v] of Object.entries(s.properties)) {
          properties[k] = convert(v, seen)
        }
        out.properties = properties
        out.additionalProperties = Boolean(s.additionalProperties)
        const required = Array.isArray(s.required)
          ? s.required.filter((k: unknown): k is string => typeof k === 'string')
          : []
        if (required.length) out.required = required
      } else {
        out.openObject = true
      }
    }
    return out
  }

  return convert(root)
}

function emitMcpNode(node: FlatSchemaNode): Record<string, unknown> {
  if (node.type === 'object' && node.openObject) {
    return {
      type: 'object',
      ...(node.description ? { description: node.description } : {}),
    }
  }
  const out: Record<string, unknown> = { type: node.type }
  if (node.description) out.description = node.description
  if (node.enum) out.enum = [...node.enum]
  if (node.minLength !== undefined) out.minLength = node.minLength
  if (node.type === 'array') {
    if (node.items) out.items = emitMcpNode(node.items)
    if (node.minItems !== undefined) out.minItems = node.minItems
    if (node.maxItems !== undefined) out.maxItems = node.maxItems
  }
  if (node.type === 'object') {
    const props: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node.properties ?? {})) {
      props[k] = emitMcpNode(v)
    }
    out.properties = props
    if (node.required?.length) out.required = [...node.required]
    out.additionalProperties = Boolean(node.additionalProperties)
  }
  return out
}

function emitDshNode(node: FlatSchemaNode): Record<string, unknown> {
  if (node.type === 'object' && node.openObject) {
    return {
      type: 'object',
      additionalProperties: true,
      properties: {},
      ...(node.description ? { description: node.description } : {}),
    }
  }
  const out: Record<string, unknown> = { type: node.type }
  if (node.description) out.description = node.description
  if (node.enum) out.enum = [...node.enum]
  if (node.type === 'array' && node.items) {
    out.items = emitDshNode(node.items)
  }
  if (node.type === 'object') {
    const required = new Set(node.required ?? [])
    out.additionalProperties = Boolean(node.additionalProperties)
    out.properties = Object.fromEntries(
      Object.entries(node.properties ?? {}).map(([k, v]) => [
        k,
        { ...emitDshNode(v), ...(required.has(k) ? { required: true } : {}) },
      ]),
    )
  }
  return out
}

/**
 * Compile a Zod tool schema into a flat, `$defs`/`$ref`/`oneOf`/`anyOf`/`const`-free
 * MCP JSON Schema object (< 2 KB per tool).
 */
export function compileMcpInputSchema(schema: z.ZodType): JsonSchemaObject {
  const flat = flattenJsonSchema(schema)
  const emitted = emitMcpNode(flat)
  return {
    type: 'object',
    properties: (emitted.properties as Record<string, unknown>) ?? {},
    ...(Array.isArray(emitted.required) && emitted.required.length
      ? { required: emitted.required as string[] }
      : {}),
    additionalProperties: Boolean(emitted.additionalProperties),
  }
}

/**
 * Compile the same Zod tool schema into a flat DSH `ParameterSchemaSpec`.
 */
export function compileDshParameterSchema(schema: z.ZodType): ParameterSchemaSpec {
  const flat = flattenJsonSchema(schema)
  const emitted = emitDshNode(flat)
  return (emitted.properties as ParameterSchemaSpec) ?? {}
}
